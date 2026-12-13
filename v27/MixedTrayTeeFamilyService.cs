using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class MixedTrayTeeFamilyService
{
    internal const string Kind = "mep_mixed_tray_tee";
    private static BridgeException Bad(string s) => new("invalid_operation",s);
    private const double Foot=304.8;
    private sealed class NoWarnings : IFailuresPreprocessor
    {
        public FailureProcessingResult PreprocessFailures(FailuresAccessor a) => a.GetFailureMessages().Count == 0
            ? FailureProcessingResult.Continue : FailureProcessingResult.ProceedWithRollBack;
    }

    internal static void ValidatePaths(JsonElement op)
    {
        InlineAccessoryFamilyService.ValidatePaths(op);
        foreach(var (key,ext) in new[]{("templatePath",".rft"),("saveRfaPath",".rfa")}){
            var p=JsonDefaults.String(op,key)!;
            if(p.Length<3||!char.IsAsciiLetter(p[0])||p[1]!=':'||p[2] is not ('\\' or '/')||
               p.Split('\\','/').Any(a=>a is "." or "..")||!string.Equals(Path.GetExtension(p),ext,StringComparison.OrdinalIgnoreCase)||
               (File.Exists(p)&&(File.GetAttributes(p)&FileAttributes.ReparsePoint)!=0))
                throw Bad("Mixed tray tee paths must be local RFT/RFA files without reparse points.");
            for(var folder=new DirectoryInfo(Path.GetDirectoryName(p)!);folder is not null;folder=folder.Parent)
                if(!folder.Exists || (folder.Attributes&FileAttributes.ReparsePoint)!=0)
                    throw Bad("Mixed tray tee directories must exist and cannot be reparse points.");
        }
        if(!string.Equals(Path.GetFileNameWithoutExtension(JsonDefaults.String(op,"saveRfaPath")),JsonDefaults.String(op,"familyName"),StringComparison.Ordinal))
            throw Bad("Mixed tray tee output filename must match familyName.");
    }
    internal static OperationReceipt Execute(Document project,JsonElement op)
    {
        ValidatePaths(op);
        var output=JsonDefaults.String(op,"saveRfaPath")!;
        var name=JsonDefaults.String(op,"familyName")!;
        var temporary=Path.Combine(Path.GetDirectoryName(output)!,".revit-auto-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temporary);
        var staging=Path.Combine(temporary,name+".rfa");
        var widths=new[]{"westWidthMm","eastWidthMm","branchWidthMm"}.Select(k=>PlanRules.Number(op,k)/Foot).ToArray();
        var heights=new[]{"westHeightMm","eastHeightMm","branchHeightMm"}.Select(k=>PlanRules.Number(op,k)/Foot).ToArray();
        var extra=PlanRules.Number(op,"armExtensionMm")/Foot;
        var hx=widths[2]/2; var hy=Math.Max(widths[0],widths[1])/2;
        XYZ[] axes=[-XYZ.BasisX,XYZ.BasisX,-XYZ.BasisY];
        double[] reach=[hx+extra,hx+extra,hy+extra];
        var ids=new List<ElementId>();
        Document? family=null;
        try{
            family=project.Application.NewFamilyDocument(JsonDefaults.String(op,"templatePath")!)??throw Bad("Cannot open the blank family template.");
            var owner=family.OwnerFamily??throw Bad("A family template is required.");
            if((owner.FamilyCategory?.Id.Value!=(long)BuiltInCategory.OST_GenericModel && owner.FamilyCategory?.Id.Value!=(long)BuiltInCategory.OST_CableTrayFitting)
               ||owner.FamilyPlacementType!=FamilyPlacementType.OneLevelBased
               ||new FilteredElementCollector(family).OfClass(typeof(GenericForm)).Any()
               ||new FilteredElementCollector(family).OfClass(typeof(ConnectorElement)).Any())
                throw Bad("Use a blank unhosted one-level model or cable tray fitting template.");
            using(var tx=new Transaction(family,"Create compact mixed tray tee")){
                if(tx.Start()!=TransactionStatus.Started)throw Bad("Could not start family transaction.");
                tx.SetFailureHandlingOptions(tx.GetFailureHandlingOptions().SetFailuresPreprocessor(new NoWarnings()).SetClearAfterRollback(true));
                owner.FamilyCategory=family.Settings.Categories.get_Item(BuiltInCategory.OST_CableTrayFitting);
                var part=owner.get_Parameter(BuiltInParameter.FAMILY_CONTENT_PART_TYPE);
                if(part is null || (part.AsInteger()!=(int)PartType.Tee && (part.IsReadOnly||!part.Set((int)PartType.Tee))))
                    throw Bad("Could not assign native Tee family part type.");
                var fm=family.FamilyManager;
                if(fm.CurrentType is null)fm.NewType("协调");
                Extrusion Block(double x0,double x1,double y0,double y1,double h){
                    using var p=SketchPlane.Create(family,Plane.CreateByNormalAndOrigin(XYZ.BasisZ,new XYZ(0,0,-h/2)));
                    XYZ[] q=[new(x0,y0,-h/2),new(x1,y0,-h/2),new(x1,y1,-h/2),new(x0,y1,-h/2)];
                    var curves=new CurveArray();for(int j=0;j<4;j++)curves.Append(Line.CreateBound(q[j],q[(j+1)%4]));
                    var profile=new CurveArrArray();profile.Append(curves);
                    return family.FamilyCreate.NewExtrusion(true,profile,p,h);
                }
                _=Block(-hx,hx,-hy,hy,heights.Max());
                Extrusion[] arms=[
                    Block(-reach[0],-hx,-widths[0]/2,widths[0]/2,heights[0]),
                    Block(hx,reach[1],-widths[1]/2,widths[1]/2,heights[1]),
                    Block(-widths[2]/2,widths[2]/2,-reach[2],-hy,heights[2])];
                family.Regenerate();
                for(int i=0;i<3;i++){
                    var ax=axes[i];var target=ax*reach[i];
                    using var g=arms[i].get_Geometry(new Options{ComputeReferences=true});
                    var face=g.OfType<Solid>().SelectMany(s=>s.Faces.Cast<Face>()).OfType<PlanarFace>()
                        .Single(f=>f.Reference!=null&&f.FaceNormal.DotProduct(ax)>.999999&&Math.Abs((f.Origin-target).DotProduct(ax))*Foot<.01);
                    using var edge=face.EdgeLoops.Cast<EdgeArray>().SelectMany(x=>x.Cast<Edge>())
                        .First(e=>{using var curve=e.AsCurve();return curve is Line l && Math.Abs(l.Direction.Z)<.001;});
                    var port=ConnectorElement.CreateCableTrayConnector(family,face.Reference,edge);
                    if(i==1)port.AssignAsPrimary();
                    void Bind(BuiltInParameter key,string suffix,double value){
                        var p=port.get_Parameter(key);
                        if(p is null||!fm.CanElementParameterBeAssociated(p))throw Bad("Cable tray connector parameter cannot bind: "+key);
                        var f=fm.AddParameter("TrayPort"+i+suffix,GroupTypeId.Geometry,p.Definition.GetDataType(),false);
                        fm.AssociateElementParameterToFamilyParameter(p,f);fm.Set(f,value);
                    }
                    Bind(BuiltInParameter.CONNECTOR_WIDTH,"Width",widths[i]);Bind(BuiltInParameter.CONNECTOR_HEIGHT,"Height",heights[i]);ids.Add(port.Id);
                }
                family.Regenerate();
                if(tx.Commit()!=TransactionStatus.Committed)throw Bad("Mixed tray tee family transaction rolled back.");
            }
            var ports=ids.Select((id,i)=>{
                var p=(ConnectorElement)family.GetElement(id);var n=p.CoordinateSystem.BasisZ;
                if(p.Domain!=Domain.DomainCableTrayConduit||p.Shape!=ConnectorProfileType.Rectangular||
                   n.DotProduct(axes[i])<.999999||p.Origin.DistanceTo(axes[i]*reach[i])*Foot>.1||
                   Math.Abs(p.CoordinateSystem.BasisY.Z)<.999999||Math.Abs(p.Width-widths[i])*Foot>.1||Math.Abs(p.Height-heights[i])*Foot>.1)
                    throw Bad("Native tray profile/axis mismatch on port "+i);
                return new{id=id.Value,widthMm=p.Width*Foot,heightMm=p.Height*Foot,axis=new[]{n.X,n.Y,n.Z},takeoutMm=reach[i]*Foot};
            }).ToArray();
            family.SaveAs(staging,new SaveAsOptions{OverwriteExistingFile=false});family.Close(false);family=null;
            string sha;using(var f=File.OpenRead(staging))sha=Convert.ToHexString(SHA256.HashData(f));
            File.Move(staging,output,false);
            return new([],[]){Evidence=new{geometryKind=Kind,familyName=name,connectorCount=3,ports,savedRfaPath=output,sha256=sha,coordinationOnly=true,loadedIntoProject=false}};
        }finally{try{family?.Close(false);}finally{if(Directory.Exists(temporary))Directory.Delete(temporary,true);}}
    }
}


