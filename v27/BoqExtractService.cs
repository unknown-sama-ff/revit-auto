using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;

namespace RevitAutoV27;

// Read-only BOQ quantity takeoff service for R21 Slice #48: revit.boq.extract.
// Aggregates physical model elements by discipline, level, category, and type with metric length/area/volume.
internal static class BoqExtractService
{
    private static BuiltInCategory[] DefaultBoqCategories => new List<BuiltInCategory>
    {
        BuiltInCategory.OST_Walls,
        BuiltInCategory.OST_Floors,
        BuiltInCategory.OST_Roofs,
        BuiltInCategory.OST_Ceilings,
        BuiltInCategory.OST_Doors,
        BuiltInCategory.OST_Windows,
        BuiltInCategory.OST_Stairs,
        BuiltInCategory.OST_StairsRailing,
        BuiltInCategory.OST_Ramps,
        BuiltInCategory.OST_Columns,
        BuiltInCategory.OST_CurtainWallPanels,
        BuiltInCategory.OST_CurtainWallMullions,
        BuiltInCategory.OST_StructuralColumns,
        BuiltInCategory.OST_StructuralFraming,
        BuiltInCategory.OST_StructuralFoundation,
        BuiltInCategory.OST_Truss,
        BuiltInCategory.OST_StructuralTruss,
        BuiltInCategory.OST_Rebar,
        BuiltInCategory.OST_PipeCurves,
        BuiltInCategory.OST_PipeFitting,
        BuiltInCategory.OST_PipeAccessory,
        BuiltInCategory.OST_DuctCurves,
        BuiltInCategory.OST_DuctFitting,
        BuiltInCategory.OST_DuctAccessory,
        BuiltInCategory.OST_CableTray,
        BuiltInCategory.OST_Conduit,
        BuiltInCategory.OST_MechanicalEquipment,
        BuiltInCategory.OST_ElectricalEquipment,
        BuiltInCategory.OST_LightingFixtures,
        BuiltInCategory.OST_PlumbingFixtures,
        BuiltInCategory.OST_Toposolid
    }.ToArray();

    private static readonly (BuiltInParameter Width, BuiltInParameter Height)[] DoorDimensions =
    [
        (BuiltInParameter.DOOR_WIDTH, BuiltInParameter.DOOR_HEIGHT),
        (BuiltInParameter.FAMILY_WIDTH_PARAM, BuiltInParameter.FAMILY_HEIGHT_PARAM),
        (BuiltInParameter.GENERIC_WIDTH, BuiltInParameter.GENERIC_HEIGHT)
    ];
    private static readonly (BuiltInParameter Width, BuiltInParameter Height)[] WindowDimensions =
    [
        (BuiltInParameter.WINDOW_WIDTH, BuiltInParameter.WINDOW_HEIGHT),
        (BuiltInParameter.FAMILY_WIDTH_PARAM, BuiltInParameter.FAMILY_HEIGHT_PARAM),
        (BuiltInParameter.GENERIC_WIDTH, BuiltInParameter.GENERIC_HEIGHT)
    ];

    private sealed class Bucket
    {
        public int Count;
        public double LengthM;
        public double AreaM2;
        public double VolumeM3;
        public double ConcreteVolumeM3;
        public double OpeningAreaM2;
        public int OpeningAreaUncalibratedCount;
        public int OpeningAreaParameterCount;
        public int OpeningAreaCodeFallbackCount;
    }

    private sealed record MaterialVolumeRow(long MaterialId, string Name, double VolumeM3, double AreaM2);

    private static readonly HashSet<string> SolidTakeoffCategories = new(StringComparer.Ordinal)
    {
        "OST_Walls", "OST_Floors", "OST_Roofs", "OST_StructuralFoundation",
        "OST_StructuralColumns", "OST_StructuralFraming", "OST_Stairs", "OST_Columns", "OST_Ramps"
    };

    private static bool IsCastInPlaceConcreteMaterial(string name)
    {
        if (string.IsNullOrWhiteSpace(name)) return false;
        if (System.Text.RegularExpressions.Regex.IsMatch(name,
                @"砌块|加气|AAC|砖|砂浆|找平|垫层|保温|隔热|防潮|防水|陶板|铝单板|铝板|涂料|石材|花岗岩|大理石|瓷砖|地砖|玻璃|石膏",
                System.Text.RegularExpressions.RegexOptions.IgnoreCase))
            return false;
        return System.Text.RegularExpressions.Regex.IsMatch(name,
            @"混凝土|concrete|\bC(?:15|20|25|30|35|40|45|50|55|60|65|70|75|80)\b",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase);
    }

    public static object Extract(Document doc, JsonElement parameters)
    {
        var req = BoqExtractRules.Parse(parameters);
        var levels = NativeCollector.Run(doc,_c => _c            .OfClass(typeof(Level))
            .Cast<Level>()
            .Select(l => new { id = l.Id.Value, name = l.Name, elevationMm = JsonDefaults.InternalToMm(l.ProjectElevation) })
            .OrderBy(l => l.id).ToArray());
        var levelNames = levels.ToDictionary(l => l.id, l => l.name);

        var targetCategories = new List<BuiltInCategory>();
        if (req.Categories is not null)
        {
            foreach (var catName in req.Categories)
            {
                if (!Enum.TryParse<BuiltInCategory>(catName, true, out var parsed))
                    throw new BridgeException("invalid_boq_extract_request", $"Unknown BuiltInCategory '{catName}'.");
                targetCategories.Add(parsed);
            }
        }
        else
        {
            targetCategories.AddRange(DefaultBoqCategories.Union(IfcExportService.InventoryCategories));
        }

        bool IsInDiscipline(string cat) =>
            req.Disciplines is null || req.Disciplines.Contains(BoqExtractRules.ClassifyDiscipline(cat));
        var coveredCategories = targetCategories.Select(cat => cat.ToString()).Where(IsInDiscipline).ToHashSet(StringComparer.Ordinal);
        // Rooms are evidence for the health check, not additional physical BOQ rows.
        if (req.Categories is null && IsInDiscipline("OST_Rooms")) coveredCategories.Add("OST_Rooms");

        using var catFilter = new ElementMulticategoryFilter(targetCategories);
        using var collector = new FilteredElementCollector(doc)
            .WhereElementIsNotElementType()
            .WherePasses(catFilter);

        var associatedStairs = new Dictionary<long, List<Stairs>>();
        if (targetCategories.Contains(BuiltInCategory.OST_StairsRailing))
        {
            using var stairCollector = new FilteredElementCollector(doc);
            foreach (var stair in stairCollector.OfClass(typeof(Stairs)).Cast<Stairs>())
                foreach (var railingId in stair.GetAssociatedRailings())
                {
                    if (!associatedStairs.TryGetValue(railingId.Value, out var hosts))
                        associatedStairs[railingId.Value] = hosts = new List<Stairs>();
                    hosts.Add(stair);
                }
        }

        var byDiscipline = new Dictionary<string, Bucket>(StringComparer.OrdinalIgnoreCase);
        var byLevel = new Dictionary<string, Bucket>(StringComparer.OrdinalIgnoreCase);
        var byGroup = new Dictionary<string, (string Discipline, string Level, string Category, string CategoryName, string FamilyName, string TypeName, string MaterialName, Bucket Totals)>(StringComparer.Ordinal);
        var details = new List<object>();
        var healthElements = new List<BoqHealthElement>();

        var totalElements = 0;
        var detailsTruncated = false;
        double grandLengthM = 0;
        double grandAreaM2 = 0;
        double grandVolumeM3 = 0;
        double grandConcreteVolumeM3 = 0;

        foreach (var el in collector)
        {
            var bic = el.Category?.BuiltInCategory.ToString() ?? "Unknown";
            var discipline = BoqExtractRules.ClassifyDiscipline(bic);
            if (req.Disciplines is not null && !req.Disciplines.Contains(discipline)) continue;

            var (levelName, levelEvidence) = el is Railing railing
                ? ResolveRailingLevel(doc, railing, levelNames, associatedStairs)
                : (ResolveLevelName(doc, el, levelNames), null);
            if (req.Levels is not null && !req.Levels.Contains(levelName)) continue;

            var lengthM = ReadLengthMeters(el);
            var areaM2 = ReadAreaSquareMeters(el);
            var volumeM3 = ReadVolumeCubicMeters(el);
            var volumeSource = volumeM3 > 0 ? "host_volume_computed" : "none";
            if (volumeM3 <= 0 && SolidTakeoffCategories.Contains(bic))
            {
                var solidVol = ReadSolidGeometryVolumeCubicMeters(doc, el);
                if (solidVol > 0)
                {
                    volumeM3 = solidVol;
                    volumeSource = "solid_geometry_fallback";
                }
            }
            var (materialName, materialVolumes, concreteVolFromLayers, materialBreakdownSource) =
                ReadMaterialInfo(doc, el, SolidTakeoffCategories.Contains(bic));
            var elemType = el.GetTypeId() != ElementId.InvalidElementId ? doc.GetElement(el.GetTypeId()) as ElementType : null;
            var familyName = elemType?.FamilyName ?? string.Empty;
            var typeName = elemType?.Name ?? el.Name ?? string.Empty;
            var categoryName = el.Category?.Name ?? bic;
            var concreteVolumeM3 = materialBreakdownSource == "native_material_takeoff"
                ? concreteVolFromLayers
                : (IsCastInPlaceConcreteMaterial(materialName) || (bic == "OST_Stairs" && volumeM3 > 0 && IsCastInPlaceConcreteMaterial($"{familyName} {typeName}")) ? volumeM3 : 0);

            var isOpening = BoqExtractRules.IsOpening(bic);
            var opening = BoqExtractRules.CalibrateOpening(bic,
                isOpening ? ReadOpeningDimensionPairs(el, elemType, bic) : [], familyName, typeName);
            long? hostId = isOpening && el is FamilyInstance fi ? fi.Host?.Id.Value : null;
            if (BoqExtractRules.IsHealthCategory(bic))
                healthElements.Add(new(el.Id.Value, bic, lengthM, areaM2, volumeM3, hostId, opening,
                    bic == "OST_Floors" && areaM2 > 0 ? ReadSlabBounds(el) : null, levelName));

            totalElements++;
            grandLengthM += lengthM;
            grandAreaM2 += areaM2;
            grandVolumeM3 += volumeM3;
            grandConcreteVolumeM3 += concreteVolumeM3;

            AddBucket(byDiscipline, discipline, lengthM, areaM2, volumeM3, concreteVolumeM3);
            AddBucket(byLevel, levelName, lengthM, areaM2, volumeM3, concreteVolumeM3);

            var groupKey = $"{discipline}|{levelName}|{bic}|{familyName}|{typeName}|{materialName}";
            if (!byGroup.TryGetValue(groupKey, out var entry))
            {
                entry = (discipline, levelName, bic, categoryName, familyName, typeName, materialName, new Bucket());
                byGroup[groupKey] = entry;
            }
            entry.Totals.Count++;
            entry.Totals.LengthM += lengthM;
            entry.Totals.AreaM2 += areaM2;
            entry.Totals.VolumeM3 += volumeM3;
            entry.Totals.ConcreteVolumeM3 += concreteVolumeM3;
            entry.Totals.OpeningAreaM2 += opening.AreaM2;
            if (isOpening)
            {
                if (opening.Source == "parameter") entry.Totals.OpeningAreaParameterCount++;
                else if (opening.Source == "code_fallback") entry.Totals.OpeningAreaCodeFallbackCount++;
                else entry.Totals.OpeningAreaUncalibratedCount++;
            }

            if (req.IncludeDetails)
            {
                if (details.Count < req.MaxDetailRows)
                {
                    var boundsMm = SolidTakeoffCategories.Contains(bic) ? ReadElementBoundsMm(el) : null;
                    details.Add(new
                    {
                        elementId = el.Id.Value,
                        uniqueId = el.UniqueId,
                        inventoryValue = el.get_Parameter(IfcExportService.InventoryGuid)?.AsString(),
                        hostId, missingHost = BoqExtractRules.MissingHost(bic, hostId),
                        discipline,
                        level = levelName,
                        levelId = isOpening && levelNames.ContainsKey(el.LevelId.Value) ? el.LevelId.Value : (long?)null,
                        levelEvidence,
                        category = bic,
                        categoryName,
                        familyName,
                        typeName,
                        material = materialName,
                        materialVolumes = materialVolumes.Length > 0
                            ? materialVolumes.Select(mv => new
                            {
                                materialId = mv.MaterialId,
                                name = mv.Name,
                                volumeM3 = BoqExtractRules.RoundMetric(mv.VolumeM3),
                                areaM2 = BoqExtractRules.RoundMetric(mv.AreaM2),
                                isConcrete = IsCastInPlaceConcreteMaterial(mv.Name)
                            }).ToArray()
                            : null,
                        materialBreakdownSource,
                        lengthM = BoqExtractRules.RoundMetric(lengthM),
                        areaM2 = BoqExtractRules.RoundMetric(areaM2),
                        volumeM3 = BoqExtractRules.RoundMetric(volumeM3),
                        concreteVolumeM3 = BoqExtractRules.RoundMetric(concreteVolumeM3),
                        volumeSource,
                        boundsMm,
                        openingWidthM = opening.WidthM.HasValue ? BoqExtractRules.RoundMetric(opening.WidthM.Value) : (double?)null,
                        openingHeightM = opening.HeightM.HasValue ? BoqExtractRules.RoundMetric(opening.HeightM.Value) : (double?)null,
                        openingAreaM2 = BoqExtractRules.RoundMetric(opening.AreaM2),
                        openingAreaSource = opening.Source,
                        mark = el.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString(),
                        typeMark = elemType?.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_MARK)?.AsString()
                    });
                }
                else
                {
                    detailsTruncated = true;
                }
            }
        }

        var hasPlacedRoom = coveredCategories.Contains("OST_Rooms") &&
            healthElements.Any(e => e.Category == "OST_Walls") &&
            healthElements.Any(e => BoqExtractRules.IsOpening(e.Category)) &&
            NativeCollector.Run(doc,_c => _c.OfCategory(BuiltInCategory.OST_Rooms).WhereElementIsNotElementType()
                .OfType<Room>().Any(room => room.Location is not null &&
                    (req.Levels is null || req.Levels.Contains(ResolveLevelName(doc, room, levelNames)))));

        return new
        {
            documentTitle = doc.Title,
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            filters = new { disciplines = req.Disciplines, categories = req.Categories, levels = req.Levels },
            levels,
            healthCheck = BoqExtractRules.EvaluateHealth(healthElements, coveredCategories, hasPlacedRoom,
                compareRoofAreaScale: req.Levels is null),
            units = new { length = "m", area = "m2", volume = "m3" },
            totals = new
            {
                elementCount = totalElements,
                lengthM = BoqExtractRules.RoundMetric(grandLengthM),
                areaM2 = BoqExtractRules.RoundMetric(grandAreaM2),
                volumeM3 = BoqExtractRules.RoundMetric(grandVolumeM3),
                concreteVolumeM3 = BoqExtractRules.RoundMetric(grandConcreteVolumeM3)
            },
            byDiscipline = byDiscipline
                .OrderBy(kv => kv.Key, StringComparer.OrdinalIgnoreCase)
                .Select(kv => new
                {
                    discipline = kv.Key,
                    count = kv.Value.Count,
                    lengthM = BoqExtractRules.RoundMetric(kv.Value.LengthM),
                    areaM2 = BoqExtractRules.RoundMetric(kv.Value.AreaM2),
                    volumeM3 = BoqExtractRules.RoundMetric(kv.Value.VolumeM3),
                    concreteVolumeM3 = BoqExtractRules.RoundMetric(kv.Value.ConcreteVolumeM3)
                }).ToArray(),
            byLevel = byLevel
                .OrderBy(kv => kv.Key, StringComparer.OrdinalIgnoreCase)
                .Select(kv => new
                {
                    level = kv.Key,
                    count = kv.Value.Count,
                    lengthM = BoqExtractRules.RoundMetric(kv.Value.LengthM),
                    areaM2 = BoqExtractRules.RoundMetric(kv.Value.AreaM2),
                    volumeM3 = BoqExtractRules.RoundMetric(kv.Value.VolumeM3),
                    concreteVolumeM3 = BoqExtractRules.RoundMetric(kv.Value.ConcreteVolumeM3)
                }).ToArray(),
            summaryRows = byGroup.Values
                .OrderBy(v => v.Discipline, StringComparer.OrdinalIgnoreCase)
                .ThenBy(v => v.Level, StringComparer.OrdinalIgnoreCase)
                .ThenBy(v => v.CategoryName, StringComparer.OrdinalIgnoreCase)
                .ThenBy(v => v.TypeName, StringComparer.OrdinalIgnoreCase)
                .Select(v => new
                {
                    discipline = v.Discipline,
                    level = v.Level,
                    category = v.Category,
                    categoryName = v.CategoryName,
                    familyName = v.FamilyName,
                    typeName = v.TypeName,
                    material = v.MaterialName,
                    count = v.Totals.Count,
                    lengthM = BoqExtractRules.RoundMetric(v.Totals.LengthM),
                    areaM2 = BoqExtractRules.RoundMetric(v.Totals.AreaM2),
                    volumeM3 = BoqExtractRules.RoundMetric(v.Totals.VolumeM3),
                    concreteVolumeM3 = BoqExtractRules.RoundMetric(v.Totals.ConcreteVolumeM3),
                    openingAreaM2 = BoqExtractRules.RoundMetric(v.Totals.OpeningAreaM2),
                    openingAreaUncalibratedCount = v.Totals.OpeningAreaUncalibratedCount,
                    openingAreaParameterCount = v.Totals.OpeningAreaParameterCount,
                    openingAreaCodeFallbackCount = v.Totals.OpeningAreaCodeFallbackCount,
                    openingAreaSource = BoqExtractRules.SummarizeOpeningSource(
                        v.Totals.OpeningAreaParameterCount, v.Totals.OpeningAreaCodeFallbackCount, v.Totals.OpeningAreaUncalibratedCount)
                }).ToArray(),
            detailsTruncated,
            detailsReturnedCount = details.Count,
            details = details.ToArray()
        };
    }

    private static IEnumerable<(double WidthFt, double HeightFt)> ReadOpeningDimensionPairs(
        Element instance, ElementType? type, string category)
    {
        var candidates = category == "OST_Doors" ? DoorDimensions : WindowDimensions;
        foreach (var (width, height) in candidates)
        {
            yield return (ReadSize(instance, width), ReadSize(instance, height));
            if (type is not null) yield return (ReadSize(type, width), ReadSize(type, height));
        }

        static double ReadSize(Element element, BuiltInParameter parameter)
        {
            // All candidates are fixed native length parameters. Do not enumerate the parameter collection.
            var value = element.get_Parameter(parameter);
            return value is { HasValue: true } ? value.AsDouble() : 0;
        }
    }

    private static BoqSlabBounds? ReadSlabBounds(Element element)
    {
        using var bounds = element.get_BoundingBox(null);
        if (bounds is null) return null;
        // The element model box is aligned to project axes. This is an overlay hint, not a solid-intersection test.
        var min = bounds.Min;
        var max = bounds.Max;
        const double toMeters = BoqExtractRules.FeetToMeters;
        return new(min.X * toMeters, min.Y * toMeters, max.X * toMeters, max.Y * toMeters,
            max.Z * toMeters, (max.Z - min.Z) * toMeters);
    }

    private static void AddBucket(Dictionary<string, Bucket> map, string key, double lengthM, double areaM2, double volumeM3, double concreteVolumeM3)
    {
        if (!map.TryGetValue(key, out var b))
        {
            b = new Bucket();
            map[key] = b;
        }
        b.Count++;
        b.LengthM += lengthM;
        b.AreaM2 += areaM2;
        b.VolumeM3 += volumeM3;
        b.ConcreteVolumeM3 += concreteVolumeM3;
    }

    private static (string Level, object? Evidence) ResolveRailingLevel(Document doc, Railing railing,
        Dictionary<long, string> levels, Dictionary<long, List<Stairs>> associatedStairs)
    {
        long? Valid(ElementId? id) => id is not null && levels.ContainsKey(id.Value) ? id.Value : null;
        long? Read(Element el, BuiltInParameter bip)
        {
            var p = el.get_Parameter(bip);
            return p is { StorageType: StorageType.ElementId } ? Valid(p.AsElementId()) : null;
        }
        long? StairLevel(Stairs stair) => Read(stair, BuiltInParameter.STAIRS_BASE_LEVEL_PARAM) ?? Valid(stair.LevelId);
        var direct = Valid(railing.LevelId) ?? Read(railing, BuiltInParameter.STAIRS_RAILING_BASE_LEVEL_PARAM);
        var host = railing.HasHost ? doc.GetElement(railing.HostId) : null;
        long? hostLevel = host switch
        {
            Stairs stair => StairLevel(stair),
            StairsRun run => run.GetStairs() is { } parent ? StairLevel(parent) : null,
            StairsLanding landing => landing.GetStairs() is { } parent ? StairLevel(parent) : null,
            Floor floor => Valid(floor.LevelId),
            _ => null
        };
        var associated = associatedStairs.TryGetValue(railing.Id.Value, out var values) ? values : new List<Stairs>();
        var (levelId, source) = BoqExtractRules.ResolveRailingLevel(direct, hostLevel, associated.Select(x => StairLevel(x) ?? -1));
        return (levelId.HasValue ? levels[levelId.Value] : "Unknown",
            new { levelId, source, hostId = host?.Id.Value, associatedStairIds = associated.Select(x => x.Id.Value).ToArray() });
    }

    private static string ResolveLevelName(Document doc, Element el, Dictionary<long, string> levelNames)
    {
        if (el.LevelId != ElementId.InvalidElementId && levelNames.TryGetValue(el.LevelId.Value, out var direct))
            return direct;

        BuiltInParameter[] candidates =
        [
            BuiltInParameter.WALL_BASE_CONSTRAINT,
            BuiltInParameter.FAMILY_LEVEL_PARAM,
            BuiltInParameter.RBS_START_LEVEL_PARAM,
            BuiltInParameter.SCHEDULE_LEVEL_PARAM,
            BuiltInParameter.INSTANCE_REFERENCE_LEVEL_PARAM,
            BuiltInParameter.ROOF_BASE_LEVEL_PARAM,
            BuiltInParameter.STAIRS_BASE_LEVEL_PARAM
        ];

        foreach (var bip in candidates)
        {
            var p = el.get_Parameter(bip);
            if (p is not null && p.StorageType == StorageType.ElementId)
            {
                var id = p.AsElementId();
                if (id != ElementId.InvalidElementId)
                {
                    if (levelNames.TryGetValue(id.Value, out var name)) return name;
                    if (doc.GetElement(id) is Level lvl) return lvl.Name;
                }
            }
        }
        return "Unassigned";
    }

    private static double ReadLengthMeters(Element el)
    {
        BuiltInParameter[] candidates = [BuiltInParameter.CURVE_ELEM_LENGTH, BuiltInParameter.INSTANCE_LENGTH_PARAM];
        foreach (var bip in candidates)
        {
            var p = el.get_Parameter(bip);
            if (p is not null && p.HasValue && p.StorageType == StorageType.Double)
            {
                var v = p.AsDouble();
                if (double.IsFinite(v) && v > 0) return v * BoqExtractRules.FeetToMeters;
            }
        }
        if (el.Location is LocationCurve lc && lc.Curve is not null)
        {
            var len = lc.Curve.Length;
            if (double.IsFinite(len) && len > 0) return len * BoqExtractRules.FeetToMeters;
        }
        return 0;
    }

    private static double ReadAreaSquareMeters(Element el)
    {
        var p = el.get_Parameter(BuiltInParameter.HOST_AREA_COMPUTED);
        if (p is not null && p.HasValue && p.StorageType == StorageType.Double)
        {
            var v = p.AsDouble();
            if (double.IsFinite(v) && v > 0) return v * BoqExtractRules.SquareFeetToSquareMeters;
        }
        return 0;
    }

    private static double ReadVolumeCubicMeters(Element el)
    {
        var p = el.get_Parameter(BuiltInParameter.HOST_VOLUME_COMPUTED);
        if (p is not null && p.HasValue && p.StorageType == StorageType.Double)
        {
            var v = p.AsDouble();
            if (double.IsFinite(v) && v > 0) return v * BoqExtractRules.CubicFeetToCubicMeters;
        }
        return 0;
    }

    private static double ReadSolidGeometryVolumeCubicMeters(Document doc, Element el)
    {
        try
        {
            using var opts = new Options { DetailLevel = ViewDetailLevel.Fine, ComputeReferences = false, IncludeNonVisibleObjects = false };
            var sumCubicFeet = SumElementSolidVolume(el, opts);
            if (sumCubicFeet <= 0 && el is Stairs stair)
            {
                foreach (var runId in stair.GetStairsRuns())
                {
                    if (doc.GetElement(runId) is { } run) sumCubicFeet += SumElementSolidVolume(run, opts);
                }
                foreach (var landingId in stair.GetStairsLandings())
                {
                    if (doc.GetElement(landingId) is { } landing) sumCubicFeet += SumElementSolidVolume(landing, opts);
                }
            }
            if (double.IsFinite(sumCubicFeet) && sumCubicFeet > 0)
                return sumCubicFeet * BoqExtractRules.CubicFeetToCubicMeters;
        }
        catch { /* ignore elements with invalid/unreadable solids */ }
        return 0;
    }

    private static double SumElementSolidVolume(Element el, Options opts)
    {
        using var geom = el.get_Geometry(opts);
        return geom is null ? 0 : SumGeometryVolume(geom);
    }

    private static double SumGeometryVolume(GeometryElement geom)
    {
        double total = 0;
        foreach (var obj in geom)
        {
            if (obj is Solid solid && solid.Volume > 1e-6)
                total += solid.Volume;
            else if (obj is GeometryInstance inst)
            {
                var instGeom = inst.GetInstanceGeometry();
                if (instGeom is not null) total += SumGeometryVolume(instGeom);
            }
        }
        return total;
    }

    private static object? ReadElementBoundsMm(Element el)
    {
        try
        {
            using var bb = el.get_BoundingBox(null);
            if (bb is null) return null;
            var min = bb.Min;
            var max = bb.Max;
            var cx = (min.X + max.X) * 0.5;
            var cy = (min.Y + max.Y) * 0.5;
            var cz = (min.Z + max.Z) * 0.5;
            return new
            {
                minXMm = BoqExtractRules.RoundMetric(JsonDefaults.InternalToMm(min.X)),
                minYMm = BoqExtractRules.RoundMetric(JsonDefaults.InternalToMm(min.Y)),
                minZMm = BoqExtractRules.RoundMetric(JsonDefaults.InternalToMm(min.Z)),
                maxXMm = BoqExtractRules.RoundMetric(JsonDefaults.InternalToMm(max.X)),
                maxYMm = BoqExtractRules.RoundMetric(JsonDefaults.InternalToMm(max.Y)),
                maxZMm = BoqExtractRules.RoundMetric(JsonDefaults.InternalToMm(max.Z)),
                centerXMm = BoqExtractRules.RoundMetric(JsonDefaults.InternalToMm(cx)),
                centerYMm = BoqExtractRules.RoundMetric(JsonDefaults.InternalToMm(cy)),
                centerZMm = BoqExtractRules.RoundMetric(JsonDefaults.InternalToMm(cz))
            };
        }
        catch { return null; }
    }

    private static (string PrimaryName, MaterialVolumeRow[] Rows, double ConcreteVolumeM3, string Source) ReadMaterialInfo(
        Document doc, Element el, bool readTakeoff)
    {
        var rows = new List<MaterialVolumeRow>();
        var concreteVolumeM3 = 0d;
        var primaryName = string.Empty;
        var hasTakeoff = false;
        try
        {
            var matIds = el.GetMaterialIds(false);
            if (matIds is not null && matIds.Count > 0)
            {
                foreach (var mid in matIds)
                {
                    if (doc.GetElement(mid) is not Material m || string.IsNullOrWhiteSpace(m.Name)) continue;
                    if (primaryName.Length == 0) primaryName = m.Name;
                    if (!readTakeoff) break;
                    double volM3 = 0;
                    double areaM2 = 0;
                    try
                    {
                        var v = el.GetMaterialVolume(mid);
                        if (double.IsFinite(v) && v > 0) volM3 = v * BoqExtractRules.CubicFeetToCubicMeters;
                    }
                    catch { /* ignore unreadable material volume */ }
                    try
                    {
                        var a = el.GetMaterialArea(mid, false);
                        if (double.IsFinite(a) && a > 0) areaM2 = a * BoqExtractRules.SquareFeetToSquareMeters;
                    }
                    catch { /* ignore unreadable material area */ }
                    if (volM3 > 0 || areaM2 > 0)
                    {
                        hasTakeoff = true;
                        rows.Add(new MaterialVolumeRow(mid.Value, m.Name, volM3, areaM2));
                        if (IsCastInPlaceConcreteMaterial(m.Name)) concreteVolumeM3 += volM3;
                    }
                }
            }
        }
        catch { /* ignore geometry-less elements */ }

        if (primaryName.Length == 0)
        {
            var sp = el.get_Parameter(BuiltInParameter.STRUCTURAL_MATERIAL_PARAM);
            if (sp is not null && sp.StorageType == StorageType.ElementId)
            {
                var mid = sp.AsElementId();
                if (mid != ElementId.InvalidElementId && doc.GetElement(mid) is Material m && !string.IsNullOrWhiteSpace(m.Name))
                    primaryName = m.Name;
            }
        }
        return (primaryName, rows.ToArray(), concreteVolumeM3, hasTakeoff ? "native_material_takeoff" : "none");
    }
}
