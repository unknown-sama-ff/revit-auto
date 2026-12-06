using System.Text.Json;
namespace RevitAutoV27;

internal static class CadSafeBatchTests
{
    internal static void Run(Action<string, Action> test)
    {
        static double Parallel(double a,double b,double c,double d,double y=0) =>
            CadWallEndOverlapRules.Parallel(a,0,b,0,200,c,y,d,y,200);
        static void Reject(Action check)
        {
            try { check(); } catch (BridgeException) { return; }
            throw new Exception("Expected conservative overlap refusal.");
        }
        static JsonElement Json(string input) => JsonDocument.Parse(input).RootElement.Clone();
        test("CAD repair accepts short offset or coincident axis end overlaps regardless of direction", () =>
        {
            if(Parallel(0,200,100,1000,50)!=100 || Parallel(200,0,900,100)!=100 || Parallel(0,200,-800,100)!=100)
                throw new Exception("Short native end interval changed.");
        });
        test("CAD repair refuses containing, duplicate, broad, side-touching, gapped and orthogonal axes", () =>
        {
            Reject(()=>Parallel(0,1000,100,300));
            Reject(()=>Parallel(0,200,0,200));
            Reject(()=>Parallel(0,200,50,1000));
            Reject(()=>Parallel(0,200,100,1000,100));
            Reject(()=>Parallel(0,200,201,1000));
            Reject(()=>CadWallEndOverlapRules.Parallel(0,0,200,0,200,100,-100,100,100,200));
            Reject(()=>Parallel(0,double.NaN,100,1000));
        });
        test("CAD strict wall operation pins existing IDs and explicit first cuts without skippable success", () =>
        {
            const string op="""{"operationType":"join_geometry","firstElementId":20,"secondElementId":21,"action":"ensure_first_cuts","ignoreAlreadyJoined":false,"skipIfUnjoinable":false,"verifiedWallEndOverlap":true}""";
            var input=GeometryJoinRules.Validate(Json(op));
            if(!input.VerifiedWallEndOverlap || !input.EnsureFirstCutting || input.FirstId!=20 || input.SecondId!=21)throw new Exception("Unsafe wall binding.");
            Reject(()=>GeometryJoinRules.Validate(Json(op.Replace("ensure_first_cuts","join"))));
            Reject(()=>GeometryJoinRules.Validate(Json(op.Replace("20","\"@fake\""))));
            Reject(()=>GeometryJoinRules.Validate(Json(op.Replace("false","true"))));
        });
        test("CAD beam and column batches bind exact two distinct native length fields", () =>
        {
            const string op="""{"operationType":"duplicate_architecture_type","sourceTypeId":20,"category":"OST_StructuralFraming","name":"Reviewed section","dimensions":[{"parameterId":-112,"name":"Native B","valueMm":200},{"parameterId":-113,"name":"Native H","valueMm":300}]}""";
            foreach(var category in new[]{"OST_StructuralFraming","OST_StructuralColumns"})
            {
                var result=ArchitectureTypeCopyRules.Validate(Json(op.Replace("OST_StructuralFraming",category)));
                if(result.Category!=category || result.Dimensions[1].ValueMm!=300 || result.Dimensions[0].ParameterId!=-112)
                    throw new Exception("Section evidence changed.");
            }
            ArchitectureTypeCopyRules.ValidatePlan([Json(op)]);
            Reject(()=>ArchitectureTypeCopyRules.ValidatePlan([Json(op),Json("""{"operationType":"create_structural_beam","symbolId":20}""")]));
            Reject(()=>ArchitectureTypeCopyRules.Validate(Json(op.Replace("-113","-112"))));
            Reject(()=>ArchitectureTypeCopyRules.RequireReadback(200,200.1));
        });
    }
}
