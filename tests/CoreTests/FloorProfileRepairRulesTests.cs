using System.Text.Json;
using RevitAutoV27;
internal static class FloorProfileRepairRulesTests
{
    static void Check(bool value){if(!value)throw new Exception("Floor repair assertion failed.");}
    static void Reject(Action a){try{a();}catch(BridgeException){return;}throw new Exception("Expected rejection.");}
    public static void Run(Action<string,Action> test)
    {
        test("floor sketch repair validates explicit before-after and all pinned cutter/dependency identities",()=>{
            static object P(double x,double y)=>new{xMm=x,yMm=y,zMm=17};
            var before=new[]{P(0,0),P(400,0),P(400,200),P(600,200),P(600,0),P(1000,0),P(1000,1000),P(0,1000)};
            var after=new[]{P(0,0),P(1000,0),P(1000,1000),P(0,1000)};
            var raw=JsonSerializer.Serialize(new{operationType="repair_floor_profile_join",targets=new[]{new{floorId=10,uniqueId="F10",beforeBoundary=before,afterBoundary=after,expectedDependencyIds=new[]{10,11,12},cutters=new[]{new{elementId=20,uniqueId="C20"}}}}});
            JsonElement J(string s)=>JsonDocument.Parse(s).RootElement.Clone();
            var result=FloorProfileRepairRules.Parse(J(raw));
            Check(result.Length==1&&FloorProfileRepairRules.AreaMm2(result[0].After)-FloorProfileRepairRules.AreaMm2(result[0].Before)==40000);
            Reject(()=>FloorProfileRepairRules.Parse(J(raw.Replace("\"elementId\":20","\"elementId\":10"))));
            Reject(()=>FloorProfileRepairRules.Parse(J(raw.Replace("[10,11,12]","[10,11,11]"))));
            Reject(()=>FloorProfileRepairRules.Parse(J(raw.Replace("C20"," "))));
        });
        test("floor sketch keeps old curve IDs when a single reviewed edge replaces one connected chain",()=>{
            OpeningPoint P(double x,double y)=>new(x,y,27);
            var requested=new[]{P(0,0),P(1000,0),P(1000,700),P(0,700)};
            var edges=new (long Id,(OpeningPoint A,OpeningPoint B) Edge)[]{
                (41,(P(0,0),P(200,0))),(42,(P(200,350),P(200,0))),(43,(P(200,350),P(600,350))),(44,(P(600,0),P(600,350))),(45,(P(600,0),P(1000,0)))};
            var replacement=new[]{(P(0,0),P(1000,0))};
            var plan=FloorProfileRepairRules.TryPreserveChain(edges.Reverse().ToArray(),replacement)??throw new Exception("Expected preserve-ID plan.");
            Check(plan.Replacements.Count==edges.Length&&plan.Replacements[42].A==P(400,0)&&plan.Replacements[42].B==P(200,0));
            var result=FloorProfileRepairRules.ExpandBoundary(requested,plan);
            Check(result.Length==8&&FloorProfileRepairRules.AreaMm2(result)==FloorProfileRepairRules.AreaMm2(requested));
            Check(plan.OrderedVertices.SequenceEqual(Enumerable.Range(0,6).Select(i=>P(200*i,0))));
            Check(FloorProfileRepairRules.TryPreserveChain(edges[..4],replacement) is null);
            Check(FloorProfileRepairRules.TryPreserveChain(edges.Append((99,(P(200,0),P(250,-50)))).ToArray(),replacement) is null);
            Check(FloorProfileRepairRules.TryPreserveChain(edges,replacement.Concat(replacement).ToArray()) is null);
        });
        test("floor identity replacement requires exact explicit old floor and dependency approvals",()=>{
            static object P(double x,double y)=>new{xMm=x,yMm=y,zMm=17};
            var before=new[]{P(0,0),P(400,0),P(400,200),P(600,200),P(600,0),P(1000,0),P(1000,1000),P(0,1000)};
            var after=new[]{P(0,0),P(1000,0),P(1000,1000),P(0,1000)};
            var raw=JsonSerializer.Serialize(new{operationType="replace_floor_profile_join",allowIdentityReplacement=true,targets=new[]{new{floorId=10,uniqueId="F10",beforeBoundary=before,afterBoundary=after,approvedDeletionDependencies=new[]{new{elementId=10,uniqueId="F10"},new{elementId=11,uniqueId="D11"}},cutters=new[]{new{elementId=20,uniqueId="C20"}}}}});
            JsonElement J(string s)=>JsonDocument.Parse(s).RootElement.Clone();
            var t=FloorProfileRepairRules.ParseReplacement(J(raw)).Single();
            Check(t.ApprovedDeletionDependencies.Count==2&&t.ApprovedDeletionDependencies[10]=="F10");
            Reject(()=>FloorProfileRepairRules.ParseReplacement(J(raw.Replace("true","false"))));
            Reject(()=>FloorProfileRepairRules.ParseReplacement(J(raw.Replace("D11"," "))));
            Reject(()=>FloorProfileRepairRules.ParseReplacement(J(raw.Replace("11","10"))));
            Reject(()=>FloorProfileRepairRules.ParseReplacement(J(raw.Replace("20","11"))));
            Reject(()=>FloorProfileRepairRules.ParseReplacement(J(raw.Replace("\"F10\"","\" \""))));
        });
        test("native IFC export GUID compression and writable diagnostic preserve stable identity and types",()=>{
            Check(FloorProfileRepairRules.CompressExportGuid(Guid.Parse("00112233-4455-6677-8899-aabbccddeeff"))=="004I8pH5LcTuYPghlCtUx$");
            Reject(()=>FloorProfileRepairRules.CompressExportGuid(Guid.Empty));
            var old=new FloorProfileRepairRules.WritableValue(123,"Synthetic","Double","test-spec",null,true,"17.3",null);
            var changed=old with {Raw="17.4"};
            Check(FloorProfileRepairRules.SameDefinition(old,changed)&&!FloorProfileRepairRules.SameValue(old,changed));
            Check(!FloorProfileRepairRules.SameDefinition(old,changed with {Spec="other-spec"}));
            Check(!FloorProfileRepairRules.SameValue(old,old with {HasValue=false,Raw=null}));
            Check(FloorProfileRepairRules.ParameterDifference(old,changed).Contains("ID=123")&&FloorProfileRepairRules.ParameterDifference(old,changed).Contains("17.3")&&FloorProfileRepairRules.ParameterDifference(old,changed).Contains("17.4"));
            Check(FloorProfileRepairRules.ParameterDifference(old,null).Contains("missing")&&FloorProfileRepairRules.ParameterDifference(null,old).Contains("extra"));
            var reference=old with {Storage="ElementId",Raw="99",ReferenceUniqueId="synthetic-99"};
            Check(!FloorProfileRepairRules.SameValue(reference,reference with {ReferenceUniqueId="reused-99"}));
        });
        test("floor replacement diagnostic is explicitly boolean and defaults to ordinary review",()=>{
            JsonElement J(string s)=>JsonDocument.Parse(s).RootElement.Clone();
            Check(!FloorProfileRepairRules.IsReplacementDiagnostic(J("{}")));
            Check(FloorProfileRepairRules.IsReplacementDiagnostic(J("""{"diagnosticOnly":true}""")));
            Check(!FloorProfileRepairRules.IsReplacementDiagnostic(J("""{"diagnosticOnly":false}""")));
            Reject(()=>FloorProfileRepairRules.IsReplacementDiagnostic(J("""{"diagnosticOnly":"true"}""")));
            Reject(()=>FloorProfileRepairRules.IsReplacementDiagnostic(J("""{"diagnosticOnly":null}""")));
        });
        test("structural root artifact requires unique approved old role, exact native ownership, and no extra relation",()=>{
            var old=new FloorProfileRepairRules.RootArtifactRole(14,"synthetic-old",11,12,13,true,"Autodesk.Revit.DB.Element",true,[14],[11,12,13,14],true);
            var next=new FloorProfileRepairRules.RootArtifactRole(24,"synthetic-new",21,22,23,true,"Autodesk.Revit.DB.Element",true,[24],[21,22,23,24],true);
            var edgeOwned=old with {Id=15,UniqueId="synthetic-edge",Children=[15],Parents=[11,12,13,15,16]};
            var approved=new Dictionary<long,string>{{14,"synthetic-old"},{15,"synthetic-edge"}};
            Check(FloorProfileRepairRules.IsUniqueApprovedRootCounterpart([old,edgeOwned],next,approved));
            Check(!FloorProfileRepairRules.IsUniqueApprovedRootCounterpart([edgeOwned],next,approved));
            Check(!FloorProfileRepairRules.IsUniqueApprovedRootCounterpart([old,old with {Id=16,UniqueId="other",Children=[16],Parents=[11,12,13,16]}],next,approved));
            Check(!FloorProfileRepairRules.IsUniqueApprovedRootCounterpart([old],next,new Dictionary<long,string>{{14,"different-uid"}}));
            foreach(var invalid in new[]{next with {Structural=false},next with {NonPhysicalAndUnbound=false},next with {RuntimeType="Autodesk.Revit.DB.FamilyInstance"},
                next with {Children=[24,91]}, next with {Parents=[21,22,23,24,99]},next with {Parents=[21,22,24]},next with {Complete=false},next with {UniqueId="synthetic-old"}})
                Check(!FloorProfileRepairRules.IsUniqueApprovedRootCounterpart([old],invalid,approved));
        });
        test("floor repair preserves native net area and volume and rejects any hidden native change",()=>{
            FloorProfileRepairRules.RequireQuantities(4,4,.8,.8,.9,.1);
            Reject(()=>FloorProfileRepairRules.RequireQuantities(4,4.02,.8,.8,.9,.1));
            Reject(()=>FloorProfileRepairRules.RequireQuantities(4,4,.8,.8,.92,.1));
            Reject(()=>FloorProfileRepairRules.RequireQuantities(4,4,.8,.81,.9,.09));
            FloorProfileRepairRules.RequireExactSet(new long[]{1,2},new long[]{2,1},"reviewed IDs");
            Reject(()=>FloorProfileRepairRules.RequireExactSet(new long[]{1,2},new long[]{1,2,3},"reviewed IDs"));
        });
    }
}
