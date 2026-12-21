using System.Text.Json;
using RevitAutoV27;

internal static class DatumBubbleRulesTests
{
    private const string Sample = """{"operationType":"move_datum_bubble","viewId":11,"elementId":12,"end":1,"expectedScale":100,"expectedExtent":"Model","expectedXMm":-12,"expectedYMm":8.3,"along":"x","deltaMm":-5}""";
    private static JsonElement Read(string raw) => JsonDocument.Parse(raw).RootElement.Clone();
    private static void Reject(params string[] raw)
    {
        try { DatumBubbleRules.ValidatePlan(raw.Select(Read).ToArray()); }
        catch (BridgeException ex) when (ex.Code=="invalid_datum_bubble") { return; }
        throw new Exception("Invalid bubble plan accepted.");
    }

    public static void Run(Action<string,Action> test)
    {
        test("only an unchanged exact view extent identity may be counted as derived",()=>{
            var witness=new DatumBubbleRules.ExtentWitness(12,"cache",11,"view",100,-1,"ExtentElem","Drawing",false);
            if (DatumBubbleRules.VerifiedExtent(witness,witness,11)!=12 ||
                DatumBubbleRules.VerifiedExtent(witness,witness,13)!=null ||
                DatumBubbleRules.VerifiedExtent(null,witness,11)!=null ||
                DatumBubbleRules.VerifiedExtent(witness,null,11)!=null)
                throw new Exception("Extent ownership guard failed.");
            foreach(var alternate in new[]{witness with {Id=14},witness with {Uid="new"},
                witness with {ViewUid="other"},witness with {Name="Element"},witness with {Scale=50},
                witness with {Pinned=true},witness with {TemplateId=20}})
                if (DatumBubbleRules.VerifiedExtent(witness,alternate,11)!=null)
                    throw new Exception("Extent signature drift accepted.");
        });
        test("view cache accounting retains coverage, truncation and native invalid-id guards",()=>{
            var recorder=new NativeChangeReceipt("doc",0);
            recorder.Record("doc",1,"commit",[],[],[17],[]);
            var raw=recorder.Snapshot(1,"probe",[],[]);
            if (!DatumBubbleRules.CacheOnly(raw,17) || DatumBubbleRules.CacheOnly(raw,null) ||
                DatumBubbleRules.CacheOnly(raw,18) || DatumBubbleRules.CacheOnly(recorder.Snapshot(1,"probe",[],[12]),17) ||
                !recorder.Snapshot(1,"probe",[],[17]).CaptureComplete)
                throw new Exception("View cache scope incorrectly classified.");
            foreach(var other in new[]{raw with {RevisionCoverageComplete=false},raw with {ElementIdsTruncated=true},
                raw with {EventMetadataTruncated=true},raw with {ObservedModifiedElementIds=[17,20]},
                raw with {ObservedDeletedElementIds=[10]},raw with {ObservedAddedElementIds=[11]}})
                if (DatumBubbleRules.CacheOnly(other,17)) throw new Exception("Unsafe cache scope accepted.");
            var invalid=new NativeChangeReceipt("doc",0);
            invalid.Record("doc",1,"commit",[],[],[17,-1],[]);
            if (DatumBubbleRules.CacheOnly(invalid.Snapshot(1,"probe",[],[]),17))
                throw new Exception("Invalid native change escaped.");
        });
        test("datum transverse leader stagger is explicit, signed, bounded and independent of length",()=>{
            var template=Sample.Replace("-5}","0,\"staggerMm\":?");
            foreach(var v in new[]{"-40","0.1","30"}) PlanRules.Validate(Read("["+template.Replace("?",v)+"}]"));
            foreach(var v in new[]{"0","0.01","-45","1e999","null"}) Reject(template.Replace("?",v)+"}");
        });
        test("grid leader changes require measured prior stagger on a view-specific end",()=>{
            var op=Sample.Replace("Model","ViewSpecific").Replace("-5}","0,\"staggerMm\":4,\"expectedGridStaggerMm\":2}");
            PlanRules.Validate(Read("["+op+"]"));
            Reject(op.Replace("ViewSpecific","Model"));
            Reject(op.Replace(":2}",":4}"));
            Reject(op.Replace(":2}",":null}"));
            Reject(op.Replace(":2}",":41}"));
        });
        test("level leader bay is bounded, paired and cannot mix plans",()=>{
            var sample=Sample.Replace("Model","ViewSpecific").Replace("-5}","155,\"staggerMm\":3,\"bayLeftGridId\":17,\"bayRightGridId\":18}");
            PlanRules.Validate(Read("["+sample+"]"));
            Reject(sample.Replace("155","251"));
            Reject(sample.Replace("ViewSpecific","Model"));
            Reject(sample.Replace(":18}",":17}"));
            Reject(sample.Replace(":18}",":12}"));
            Reject(sample.Replace("155","0"));
            Reject(sample.Replace("\"x\"","\"y\""));
            Reject(sample.Replace(",\"bayLeftGridId\":17",""));
            Reject(sample.Replace(",\"staggerMm\":3",""));
            Reject(sample,Sample.Replace(":12,",":19,"));
            if (!DatumBubbleRules.InsideBay(38,20,88) || DatumBubbleRules.InsideBay(37,20,88) ||
                DatumBubbleRules.InsideBay(39,20,88) || DatumBubbleRules.InsideBay(38,88,20))
                throw new Exception("Bay margin guard failed.");
        });
        test("datum moves preserve existing view, scale, axis and signed paper units",()=>{
            var value=DatumBubbleRules.Parse(Read(Sample));
            if (value!=new DatumBubbleRules.Move(11,12,1,100,"Model",-12,8.3,"x",-5))
                throw new Exception("Unexpected bubble contract.");
            PlanRules.Validate(Read("["+Sample+","+Sample.Replace(":12,",":13,").Replace("Model","ViewSpecific")+"]"));
        });
        test("datum moves fail closed for malformed extent or ambiguous units",()=>{
            foreach(var invalid in new[]{"0","0.05","-40.01","null","1e999","\"1\""})
                Reject(Sample.Replace("-5}",invalid+"}"));
            Reject(Sample.Replace("Model","model"));
            Reject(Sample.Replace("\"x\"","\"z\""));
            Reject(Sample.Replace("\"end\":1","\"end\":2"));
            Reject(Sample.Replace("}",",\"force\":true}"));
            Reject(Sample.Replace("}",",\"end\":0}"));
        });
        test("datum plans reject duplicate targets, cross-view and mixed edits",()=>{
            var other=Sample.Replace(":12,",":13,");
            Reject(Sample,Sample);
            Reject(Sample,other.Replace(":11,",":10,"));
            Reject(Sample,other.Replace("100","200"));
            Reject(Sample,"{\"operationType\":\"set_parameter\"}");
            Reject(Enumerable.Range(100,65).Select(x=>Sample.Replace(":12,",":"+x+",")).ToArray());
        });
    }
}
