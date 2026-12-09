using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;

namespace RevitAutoV27;

internal static class MepRoutingPreferencesService
{
    private static BridgeException Invalid(string s)=>MepRoutingPreferencesRules.Invalid(s);
    private static RoutingPreferenceRuleGroupType Group(string r)=>r switch {
        "elbow"=>RoutingPreferenceRuleGroupType.Elbows,"tee"=>RoutingPreferenceRuleGroupType.Junctions,
        "cross"=>RoutingPreferenceRuleGroupType.Crosses,"transition"=>RoutingPreferenceRuleGroupType.Transitions,_=>throw Invalid(r)};
    private static Parameter TraySlot(CableTrayType t,string r)
    {
        var bip=r switch { "elbow"=>BuiltInParameter.RBS_CURVETYPE_DEFAULT_HORIZONTAL_BEND_PARAM,
            "tee"=>BuiltInParameter.RBS_CURVETYPE_DEFAULT_TEE_PARAM, "cross"=>BuiltInParameter.RBS_CURVETYPE_DEFAULT_CROSS_PARAM,
            "transition"=>BuiltInParameter.RBS_CURVETYPE_DEFAULT_TRANSITION_PARAM,_=>throw Invalid(r)};
        var p=t.get_Parameter(bip);
        if(!t.IsWithFitting || p==null || p.IsReadOnly || p.StorageType!=StorageType.ElementId)
            throw Invalid("This cable tray type has no writable native fitting slot for "+r);
        return p;
    }
    private static ElementType Target(Document d,MepRoutingPreferencesRules.Input s) =>
        d.GetElement(new ElementId(s.TypeId)) is ElementType t && (s.Tray ? t is CableTrayType : t is DuctType) ? t : throw Invalid("Target type class mismatch.");
    private static FamilySymbol Symbol(Document d,ElementType target,string role,long id)
    {
        var tray=target is CableTrayType;
        if(d.GetElement(new ElementId(id)) is not FamilySymbol s ||
            s.Category?.Id.Value!=(long)(tray?BuiltInCategory.OST_CableTrayFitting:BuiltInCategory.OST_DuctFitting)) throw Invalid("Incompatible fitting symbol.");
        var part=new[]{s.Family as Element,s}.SelectMany(e=>new[]{e.get_Parameter(BuiltInParameter.FAMILY_CONTENT_PART_TYPE),e.get_Parameter(BuiltInParameter.RBS_PART_TYPE)})
            .Where(p=>p?.StorageType==StorageType.Integer && p.HasValue).Select(p=>((PartType)p!.AsInteger()).ToString()).FirstOrDefault(p=>p!="Undefined");
        var suffix=role switch{"elbow"=>"Elbow","cross"=>"Cross","transition"=>"Transition",_=>"Tee"};
        var expected=target is CableTrayType cable ? cable.ShapeType.ToString()+"CableTray"+suffix : suffix;
        if(!string.Equals(part,expected,StringComparison.Ordinal)) throw Invalid("Fitting part type does not match "+role);
        return s;
    }
    internal static void Validate(Document d,JsonElement op)
    {
        var s=MepRoutingPreferencesRules.Parse(op); var type=Target(d,s);
        foreach(var (role,id) in s.Fittings) { _=Symbol(d,type,role,id); if(type is CableTrayType t) _=TraySlot(t,role); }
    }
    internal static OperationReceipt Apply(Document d,JsonElement op)
    {
        Validate(d,op); var s=MepRoutingPreferencesRules.Parse(op); var type=Target(d,s);
        // Only prepend to the requested duct groups. Existing priority and size criteria remain untouched.
        foreach(var (role,id) in s.Fittings)
        {
            if(type is CableTrayType t) { var p=TraySlot(t,role); if(p.AsElementId().Value!=id && !p.Set(new ElementId(id))) throw Invalid("Cable tray fitting assignment rejected."); }
            else { using var m=((DuctType)type).RoutingPreferenceManager; var g=Group(role);
                using var rule=new RoutingPreferenceRule(new ElementId(id),"Reviewed default "+role);
                using var all=PrimarySizeCriterion.All(); rule.AddCriterion(all);
                if(m.GetNumberOfRules(g)==0) m.AddRule(g,rule); else { using var first=m.GetRule(g,0);
                    bool same=false;
                    if(first.MEPPartId.Value==id && first.NumberOfCriteria==1) { using var c=first.GetCriterion(0); same=c is PrimarySizeCriterion match && match.MinimumSize==all.MinimumSize && match.MaximumSize==all.MaximumSize; }
                    if(!same) m.AddRule(g,rule,0);
                }
            }
        }
        void Verify() { var native=Target(d,s); foreach(var (role,id) in s.Fittings)
            { long actual; if(native is CableTrayType t) actual=TraySlot(t,role).AsElementId().Value;
              else { using var m=((DuctType)native).RoutingPreferenceManager; using var rule=m.GetRule(Group(role),0);
                actual=rule.MEPPartId.Value; using var all=PrimarySizeCriterion.All(); using var criterion=rule.GetCriterion(0);
                if(rule.NumberOfCriteria!=1 || criterion is not PrimarySizeCriterion c || c.MinimumSize!=all.MinimumSize || c.MaximumSize!=all.MaximumSize)
                    throw Invalid("Default fitting criterion readback mismatch."); }
              if(actual!=id) throw Invalid("Default fitting id readback mismatch."); } }
        d.Regenerate(); Verify();
        return new([], [type.Id.Value]) { Evidence=new { typeId=type.Id.Value,fittings=s.Fittings,nativeReadbackVerified=true },VerifyBimReadback=Verify };
    }
}
