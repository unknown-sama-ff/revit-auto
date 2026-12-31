using RevitAutoV27;
internal static class RoomAreaNativeGuardRulesTests
{
    public static void Run(Action<string,Action> test)
    {
        void Check(bool actual,bool wanted,string label)=>test("room area scope: "+label,()=>{if(actual!=wanted)throw new Exception(label);});
        var before=new Dictionary<long,string>{{1,"existing one"},{2,"existing two"}};var after=new Dictionary<long,string>{{1,"existing one"},{2,"existing two"},{3,"new"}};
Check(RoomAreaNativeGuardRules.EvidenceSafe(true,true,true,false,false,1,0,0),true,"complete native delta");
Check(RoomAreaNativeGuardRules.EvidenceSafe(false,true,true,false,false,1,0,0),false,"truncated native delta");
Check(RoomAreaNativeGuardRules.EvidenceSafe(true,true,true,false,false,0,0,0),false,"missing events");
Check(RoomAreaNativeGuardRules.EvidenceSafe(true,true,true,false,false,1,1,0),false,"deletion rejected");
Check(RoomAreaNativeGuardRules.EvidenceSafe(true,true,true,false,false,1,0,1),false,"declared modification rejected");
Check(RoomAreaNativeGuardRules.ExistingSealsMatch(before,after,new HashSet<long>{3}),true,"preserved old rooms and exact new room");
Check(RoomAreaNativeGuardRules.ExistingSealsMatch(before,new Dictionary<long,string>{{1,"changed boundary"},{2,"existing two"},{3,"new"}},new HashSet<long>{3}),false,"old boundary change");
Check(RoomAreaNativeGuardRules.ExistingSealsMatch(before,new Dictionary<long,string>{{1,"existing one"},{3,"new"}},new HashSet<long>{3}),false,"old Room deleted");
Check(RoomAreaNativeGuardRules.ExistingSealsMatch(before,new Dictionary<long,string>{{1,"existing one"},{2,"existing two"},{3,"new"},{4,"extra"}},new HashSet<long>{3}),false,"undeclared Room added");
Check(RoomAreaNativeGuardRules.ExistingSealsMatch(before,before,new HashSet<long>{1}),false,"old ID reused as new");
Check(RoomAreaNativeGuardRules.RelatedMetadata(true,false,true),true,"nonphysical related metadata allowed");
Check(RoomAreaNativeGuardRules.RelatedMetadata(true,false,false),false,"unrelated metadata rejected");
Check(RoomAreaNativeGuardRules.RelatedMetadata(false,false,true),false,"physical change rejected");
Check(RoomAreaNativeGuardRules.RelatedMetadata(true,true,true),false,"old Room modified rejected");
Check(RoomAreaNativeGuardRules.EvidenceSafe(true,false,true,false,false,1,0,0),false,"incomplete revision coverage");
Check(RoomAreaNativeGuardRules.EvidenceSafe(true,true,false,false,false,1,0,0),false,"incomplete element evidence");
Check(RoomAreaNativeGuardRules.EvidenceSafe(true,true,true,true,false,1,0,0),false,"truncated ID list");
Check(RoomAreaNativeGuardRules.EvidenceSafe(true,true,true,false,true,1,0,0),false,"truncated event metadata");
    }
}
