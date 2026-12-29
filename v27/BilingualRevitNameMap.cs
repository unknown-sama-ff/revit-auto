using System.Collections.ObjectModel;

namespace RevitAutoV27;

// Language-independent canonical mapping between Chinese / English Revit category & parameter
// display names and BuiltInCategory / BuiltInParameter enum names.
// Pure C# (zero Revit API dependencies) so CoreTests validates all mappings offline.
internal static class BilingualRevitNameMap
{
    internal const string Feature = "bilingual-revit-names-v1";

    private static readonly ReadOnlyDictionary<string, string> CategoryAliases = BuildMap(new (string Ost, string[] Aliases)[]
    {
        ("OST_Walls", ["墙", "墙体", "walls", "wall"]),
        ("OST_Doors", ["门", "doors", "door"]),
        ("OST_Windows", ["窗", "窗户", "windows", "window"]),
        ("OST_Floors", ["楼板", "板", "floors", "floor"]),
        ("OST_Roofs", ["屋顶", "屋面", "roofs", "roof"]),
        ("OST_Ceilings", ["天花板", "吊顶", "ceilings", "ceiling"]),
        ("OST_Rooms", ["房间", "rooms", "room"]),
        ("OST_Areas", ["面积", "areas", "area"]),
        ("OST_Stairs", ["楼梯", "stairs", "stair"]),
        ("OST_StairsRailing", ["栏杆扶手", "栏杆", "扶手", "railings", "railing"]),
        ("OST_Ramps", ["坡道", "ramps", "ramp"]),
        ("OST_Columns", ["柱", "建筑柱", "columns", "column"]),
        ("OST_StructuralColumns", ["结构柱", "structural columns", "structural column"]),
        ("OST_StructuralFraming", ["结构框架", "结构梁", "梁", "structural framing", "beams", "beam"]),
        ("OST_StructuralFoundation", ["结构基础", "基础", "独基", "条基", "桩承台", "structural foundations", "structural foundation", "foundations"]),
        ("OST_Rebar", ["结构钢筋", "钢筋", "structural rebar", "rebar"]),
        ("OST_StructConnections", ["结构连接", "structural connections", "structural connection"]),
        ("OST_CurtainWallPanels", ["幕墙嵌板", "curtain panels", "curtain panel"]),
        ("OST_CurtainWallMullions", ["幕墙竖梃", "竖梃", "curtain wall mullions", "mullions"]),
        ("OST_GenericModel", ["常规模型", "generic models", "generic model"]),
        ("OST_Furniture", ["家具", "furniture"]),
        ("OST_Casework", ["橱柜", "家具橱柜", "casework"]),
        ("OST_Toposolid", ["地形实体", "地形", "场地", "toposolid", "toposolids"]),
        ("OST_Site", ["场地构件", "site"]),
        ("OST_Levels", ["标高", "levels", "level"]),
        ("OST_Grids", ["轴网", "轴线", "grids", "grid"]),
        ("OST_Views", ["视图", "views", "view"]),
        ("OST_Sheets", ["图纸", "sheets", "sheet"]),
        ("OST_Schedules", ["明细表", "schedules", "schedule"]),
        ("OST_DuctCurves", ["风管", "ducts", "duct"]),
        ("OST_FlexDuctCurves", ["软风管", "flex ducts", "flex duct"]),
        ("OST_DuctFitting", ["风管管件", "duct fittings", "duct fitting"]),
        ("OST_DuctAccessory", ["风管附件", "风阀", "duct accessories", "duct accessory"]),
        ("OST_DuctTerminal", ["风道末端", "风口", "air terminals", "air terminal"]),
        ("OST_DuctInsulations", ["风管隔热层", "风管保温", "duct insulations"]),
        ("OST_PipeCurves", ["管道", "水管", "pipes", "pipe"]),
        ("OST_FlexPipeCurves", ["软管", "flex pipes", "flex pipe"]),
        ("OST_PipeFitting", ["管件", "管道管件", "pipe fittings", "pipe fitting"]),
        ("OST_PipeAccessory", ["管道附件", "阀门", "pipe accessories", "pipe accessory"]),
        ("OST_PipeInsulations", ["管道隔热层", "管道保温", "pipe insulations"]),
        ("OST_PlumbingFixtures", ["卫浴装置", "洁具", "plumbing fixtures", "plumbing fixture"]),
        ("OST_Sprinklers", ["喷头", "喷淋头", "sprinklers", "sprinkler"]),
        ("OST_MechanicalEquipment", ["机械设备", "暖通设备", "水泵", "mechanical equipment"]),
        ("OST_ElectricalEquipment", ["电气设备", "配电箱", "配电柜", "electrical equipment"]),
        ("OST_ElectricalFixtures", ["电气装置", "插座", "electrical fixtures", "electrical fixture"]),
        ("OST_LightingFixtures", ["照明设备", "灯具", "lighting fixtures", "lighting fixture"]),
        ("OST_LightingDevices", ["照明装置", "开关", "lighting devices", "lighting device"]),
        ("OST_CableTray", ["电缆桥架", "桥架", "cable trays", "cable tray"]),
        ("OST_CableTrayFitting", ["电缆桥架配件", "桥架配件", "cable tray fittings"]),
        ("OST_Conduit", ["线管", "电线管", "conduits", "conduit"]),
        ("OST_ConduitFitting", ["线管配件", "conduit fittings"]),
        ("OST_Wire", ["导线", "电线", "wires", "wire"]),
        ("OST_ElectricalCircuit", ["电气线路", "回路", "electrical circuits", "electrical circuit"]),
        ("OST_MEPSpaces", ["空间", "mep spaces", "spaces"]),
        ("OST_FireAlarmDevices", ["火警装置", "火灾报警装置", "fire alarm devices"]),
        ("OST_DataDevices", ["数据装置", "data devices"]),
        ("OST_CommunicationDevices", ["通讯装置", "communication devices"]),
        ("OST_Lines", ["线", "详图线", "模型线", "lines"]),
        ("OST_TextNotes", ["文字注释", "文字", "text notes"]),
        ("OST_Dimensions", ["尺寸标注", "dimensions"]),
        ("OST_ModelGroups", ["模型组", "model groups"]),
    });

    private static readonly ReadOnlyDictionary<string, string> ParameterAliases = BuildMap(new (string Bip, string[] Aliases)[]
    {
        ("ALL_MODEL_MARK", ["标记", "编号标记", "mark"]),
        ("ALL_MODEL_TYPE_MARK", ["类型标记", "type mark"]),
        ("ALL_MODEL_INSTANCE_COMMENTS", ["注释", "备注", "comments", "comment"]),
        ("ALL_MODEL_TYPE_COMMENTS", ["类型注释", "type comments"]),
        ("ALL_MODEL_DESCRIPTION", ["说明", "描述", "description"]),
        ("ALL_MODEL_MANUFACTURER", ["制造商", "厂家", "manufacturer"]),
        ("ALL_MODEL_MODEL", ["型号", "model"]),
        ("ALL_MODEL_COST", ["成本", "单价", "cost"]),
        ("WALL_BASE_CONSTRAINT", ["底部约束", "base constraint"]),
        ("WALL_BASE_OFFSET", ["底部偏移", "base offset"]),
        ("WALL_HEIGHT_TYPE", ["顶部约束", "top constraint"]),
        ("WALL_TOP_OFFSET", ["顶部偏移", "top offset"]),
        ("WALL_USER_HEIGHT_PARAM", ["无连接高度", "unconnected height"]),
        ("WALL_STRUCTURAL_SIGNIFICANT", ["结构", "structural"]),
        ("WALL_KEY_REF_PARAM", ["定位线", "location line"]),
        ("WALL_ATTR_ROOM_BOUNDING", ["房间边界", "room bounding"]),
        ("FAMILY_BASE_LEVEL_PARAM", ["底部标高", "base level"]),
        ("FAMILY_BASE_LEVEL_OFFSET_PARAM", ["底部标高偏移", "柱底部偏移", "base level offset"]),
        ("FAMILY_TOP_LEVEL_PARAM", ["顶部标高", "top level"]),
        ("FAMILY_TOP_LEVEL_OFFSET_PARAM", ["顶部标高偏移", "柱顶部偏移", "top level offset"]),
        ("FAMILY_LEVEL_PARAM", ["标高", "参照标高", "level", "reference level"]),
        ("SCHEDULE_LEVEL_PARAM", ["楼层标高", "schedule level"]),
        ("INSTANCE_ELEVATION_PARAM", ["自标高的高度偏移", "高程偏移", "elevation from level", "offset from host"]),
        ("FLOOR_HEIGHTABOVELEVEL_PARAM", ["自标高的高度偏移(板)", "楼板高度偏移", "height offset from level"]),
        ("CEILING_HEIGHTABOVELEVEL_PARAM", ["自标高的高度偏移(天花)", "天花板高度偏移"]),
        ("ROOF_LEVEL_OFFSET_PARAM", ["自标高的基准偏移", "base offset from level"]),
        ("HOST_AREA_COMPUTED", ["面积", "计算面积", "area"]),
        ("HOST_VOLUME_COMPUTED", ["体积", "计算体积", "volume"]),
        ("CURVE_ELEM_LENGTH", ["长度", "length"]),
        ("DOOR_WIDTH", ["门宽", "宽度", "width"]),
        ("DOOR_HEIGHT", ["门高", "高度", "height"]),
        ("WINDOW_WIDTH", ["窗宽", "window width"]),
        ("WINDOW_HEIGHT", ["窗高", "window height"]),
        ("INSTANCE_SILL_HEIGHT_PARAM", ["底高度", "窗台高度", "sill height"]),
        ("INSTANCE_HEAD_HEIGHT_PARAM", ["顶高度", "过梁高度", "head height"]),
        ("ROOM_NAME", ["房间名称", "名称", "room name", "name"]),
        ("ROOM_NUMBER", ["房间编号", "编号", "room number", "number"]),
        ("ROOM_AREA", ["房间面积", "room area"]),
        ("ROOM_DEPARTMENT", ["部门", "使用功能", "department"]),
        ("STRUCTURAL_MATERIAL_PARAM", ["结构材质", "structural material"]),
        ("MATERIAL_ID_PARAM", ["材质", "material"]),
        ("ELEM_PARTITION_PARAM", ["工作集", "workset"]),
        ("PHASE_CREATED", ["创建的阶段", "phase created"]),
        ("PHASE_DEMOLISHED", ["拆除的阶段", "phase demolished"]),
        ("SHEET_NAME", ["图纸名称", "sheet name"]),
        ("SHEET_NUMBER", ["图纸编号", "sheet number"]),
        ("VIEW_NAME", ["视图名称", "view name"]),
        ("VIEW_SCALE", ["视图比例", "view scale"]),
        ("RBS_PIPE_DIAMETER_PARAM", ["管径", "直径", "diameter"]),
        ("RBS_PIPE_SLOPE", ["坡度", "slope"]),
        ("RBS_CURVE_WIDTH_PARAM", ["风管宽度", "桥架宽度", "duct width", "tray width"]),
        ("RBS_CURVE_HEIGHT_PARAM", ["风管高度", "桥架高度", "duct height", "tray height"]),
        ("RBS_OFFSET_PARAM", ["中间高程", "中心标高", "middle elevation", "offset"]),
        ("RBS_SYSTEM_NAME_PARAM", ["系统名称", "system name"]),
        ("RBS_SYSTEM_CLASSIFICATION_PARAM", ["系统分类", "system classification"]),
        ("RBS_DUCT_SYSTEM_TYPE_PARAM", ["风管系统类型", "duct system type"]),
        ("RBS_PIPING_SYSTEM_TYPE_PARAM", ["管道系统类型", "piping system type"]),
        ("ELEM_FAMILY_PARAM", ["族", "family"]),
        ("ELEM_TYPE_PARAM", ["类型", "type"]),
        ("ELEM_FAMILY_AND_TYPE_PARAM", ["族与类型", "family and type"]),
        ("KEYNOTE_PARAM", ["注释记号", "keynote"]),
        ("UNIFORMAT_CODE", ["部件代码", "assembly code"]),
        ("FIRE_RATING", ["防火等级", "耐火极限", "fire rating"]),
    });

    private static ReadOnlyDictionary<string, string> BuildMap((string Canonical, string[] Aliases)[] rows)
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (canonical, aliases) in rows)
        {
            map[NormalizeKey(canonical)] = canonical;
            foreach (var alias in aliases)
            {
                var k = NormalizeKey(alias);
                if (!map.ContainsKey(k)) map[k] = canonical;
            }
        }
        return new ReadOnlyDictionary<string, string>(map);
    }

    internal static string NormalizeKey(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
        return string.Join(' ', raw.Trim().Replace('：', ':').Replace('（', '(').Replace('）', ')')
            .Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
            .ToLowerInvariant();
    }

    internal static bool TryResolveBuiltInCategoryName(string? input, out string ostName)
    {
        ostName = string.Empty;
        if (string.IsNullOrWhiteSpace(input)) return false;
        var trimmed = input.Trim();
        if (trimmed.StartsWith("OST_", StringComparison.OrdinalIgnoreCase))
        {
            ostName = trimmed;
            return true;
        }
        return CategoryAliases.TryGetValue(NormalizeKey(trimmed), out ostName!);
    }

    internal static bool TryResolveBuiltInParameterName(string? input, out string bipName)
    {
        bipName = string.Empty;
        if (string.IsNullOrWhiteSpace(input)) return false;
        var trimmed = input.Trim();
        if (trimmed.StartsWith("BIP:", StringComparison.OrdinalIgnoreCase))
        {
            bipName = trimmed.Substring(4).Trim();
            return bipName.Length > 0;
        }
        return ParameterAliases.TryGetValue(NormalizeKey(trimmed), out bipName!);
    }

    internal static int CategoryAliasCount => CategoryAliases.Count;
    internal static int ParameterAliasCount => ParameterAliases.Count;
}
