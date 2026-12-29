using System.IO;
using System.Security.Cryptography;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;

namespace RevitAutoV27;
internal static class CoordinationLightingFamilyPrototype
{
    internal const string Kind="coordination_lighting_connector_retrofit";
    private static BridgeException Reject(string text)=>new("lighting_connector_retrofit_rejected",text);
    private static GenericForm[] Forms(Document d)=>NativeCollector.Run(d,_c => _c.OfClass(typeof(GenericForm))
        .Cast<GenericForm>().OrderBy(x=>x.Id.Value).ToArray());
    private static Solid[] Solids(Element e,Options o)=>e.get_Geometry(o)?.OfType<Solid>().Where(x=>x.Volume>1e-10).ToArray()??[];
    private static string Snapshot(Document d)
    {
        using var o=new Options{DetailLevel=ViewDetailLevel.Fine,IncludeNonVisibleObjects=true};
        var rows=Forms(d).SelectMany(f=>Solids(f,o).Select(s=>FormattableString.Invariant($"{f.Id.Value}:{s.Volume:R}:")+
            string.Join(";",s.Edges.Cast<Edge>().SelectMany(e=>e.Tessellate())
            .Select(p=>FormattableString.Invariant($"{p.X:R},{p.Y:R},{p.Z:R}")).Distinct().OrderBy(v=>v,StringComparer.Ordinal))))
            .OrderBy(v=>v,StringComparer.Ordinal).ToArray();
        if(rows.Length==0)throw Reject("Source family has no supported solid body.");
        return string.Join("|",rows);
    }

    internal static Family Source(Document project,ElementId id)
    {
        if(project.IsFamilyDocument || project.IsReadOnly || project.GetElement(id) is not Family f || !f.IsEditable || f.IsInPlace ||
           f.FamilyCategory?.Id.Value!=(long)BuiltInCategory.OST_LightingFixtures ||
           !(f.Name.StartsWith("RA_Gen_Coord_",StringComparison.Ordinal)||f.Name.StartsWith("RA_自建_",StringComparison.Ordinal)) ||
           f.GetFamilySymbolIds().Count!=1)
            throw Reject("Source must be an editable generated Lighting Fixtures family with one type.");
        return f;
    }

    internal static object Execute(Document project,ElementId id,string output,Action<Document,ConnectorElement> bind)
    {
        var source=Source(project,id);
        if(project.IsModifiable)throw Reject("Isolated family editing requires no open project transaction.");
        if(File.Exists(output)||Directory.Exists(output))throw Reject("New RFA required.");
        var parent=Path.GetDirectoryName(output)!;
        if(!Directory.Exists(parent))throw Reject("Validated output parent must already exist.");
        var tmpDir=Path.Combine(parent,".retrofit-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmpDir);
        var tmp=Path.Combine(tmpDir,Path.GetFileName(output));
        Document? fam=null;
        try
        {
            fam=project.EditFamily(source);
            var placement=source.FamilyPlacementType;
            if(fam.OwnerFamily?.FamilyPlacementType!=placement || NativeCollector.Run(fam,_c => _c.OfClass(typeof(ConnectorElement)).Any() ) ||
               NativeCollector.Run(fam,_c => _c.OfClass(typeof(FamilyInstance)).Any() ) ||
               Forms(fam).Any(f=>f is not Extrusion))
                throw Reject("Requires a connectorless, non-nested family with simple extrusion forms.");
            var before=Snapshot(fam);
            using(var t=new Transaction(fam,"Retrofit coordination lighting connector"))
            {
                if(t.Start()!=TransactionStatus.Started)throw Reject("Could not start isolated family transaction.");
                RevitTransactionRunner.Attach(t, FailurePolicyMode.StrictZeroWarnings);
                using var o=new Options{DetailLevel=ViewDetailLevel.Fine,ComputeReferences=true};
                var faces=Forms(fam).SelectMany(f=>Solids(f,o)).SelectMany(s=>s.Faces.Cast<Face>()).OfType<PlanarFace>()
                    .Where(f=>f.Reference!=null&&f.FaceNormal.Z>0.999999).ToArray();
                if(faces.Length==0)throw Reject("No referenced native upper face.");
                var top=faces.Max(f=>f.Origin.Z);
                var highest=faces.Where(f=>Math.Abs(f.Origin.Z-top)<1e-8).ToArray();
                if(highest.Length!=1)throw Reject("Source has ambiguous upper faces.");
                var c=ConnectorElement.CreateElectricalConnector(fam,ElectricalSystemType.PowerCircuit,highest[0].Reference);
                fam.Regenerate();bind(fam,c);fam.Regenerate();
                if(c.Domain!=Domain.DomainElectrical || !c.IsPrimary || c.CoordinateSystem.BasisZ.Z<0.999999 ||
                   Math.Abs(c.Origin.Z-top)>0.1/304.8 || Snapshot(fam)!=before)
                    throw Reject("Native connector orientation, seat, or original geometry changed.");
                if(t.Commit()!=TransactionStatus.Committed)throw Reject("Family connector transaction did not commit.");
            }
            if(Snapshot(fam)!=before || fam.OwnerFamily?.FamilyPlacementType!=placement ||
                NativeCollector.Run(fam,_c => _c.OfClass(typeof(ConnectorElement)).GetElementCount())!=1 ||
                fam.OwnerFamily?.FamilyCategory?.Id.Value!=(long)BuiltInCategory.OST_LightingFixtures)
                throw Reject("Post-commit geometry, placement, family category or connector count mismatch.");
            fam.SaveAs(tmp,new SaveAsOptions{OverwriteExistingFile=false});fam.Close(false);fam=null;
            string hash;using(var stream=File.OpenRead(tmp))hash=Convert.ToHexString(SHA256.HashData(stream));
            File.Move(tmp,output,overwrite:false);
            return new {sourceFamilyId=id.Value,geometryKind=Kind,familyName=Path.GetFileNameWithoutExtension(output),
                savedRfaPath=output,sha256=hash,connectorCount=1,sourceGeometryVerified=true,
                electrical=new {voltageV=220,poles=1,apparentLoadVa=40,powerFactor=.9},loadedIntoProject=false,coordinationOnly=true};
        }
        finally
        {
            if(fam is not null)fam.Close(false);
            if(File.Exists(tmp))File.Delete(tmp);
            if(Directory.Exists(tmpDir))Directory.Delete(tmpDir,false);
        }
    }
}
