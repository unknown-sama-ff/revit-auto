namespace RevitAutoV27;
internal static class IsolatedWallEndProbeRules
{
    internal static bool BodyEquivalent(double oldVolume,double newVolume,double intersection,double oldOnly,double newOnly,double oldArea,double newArea)
    {const double v=1e-6,a=1e-6;return new[]{oldVolume,newVolume,intersection,oldOnly,newOnly,oldArea,newArea}.All(double.IsFinite)&&oldVolume>0&&newVolume>0&&oldArea>0&&newArea>0&&intersection>=0&&oldOnly>=0&&newOnly>=0&&Math.Abs(oldVolume-newVolume)<=v&&Math.Abs(oldVolume-intersection)<=v&&Math.Abs(newVolume-intersection)<=v&&oldOnly+newOnly<=v&&Math.Abs(oldArea-newArea)<=a;}
    internal static bool ReceiptSafe(bool complete,bool revisions,bool elements,bool idsTruncated,bool eventsTruncated,int eventCount,long[] added,long[] modified,long[] deleted,long temporaryLine,long sketch,long wall,long neighbor)
    {return complete&&revisions&&elements&&!idsTruncated&&!eventsTruncated&&eventCount==1&&deleted.Length==0&&temporaryLine>0&&sketch>0&&temporaryLine!=sketch&&wall>0&&neighbor>0&&wall!=neighbor&&added.Order().SequenceEqual(new[]{temporaryLine,sketch}.Order())&&!modified.Except(added).Except(new[]{wall,neighbor}).Any()&&modified.Contains(wall);}
    internal static bool MembershipSafe(long[] before,long[] after,long other,bool canJoin)=>!before.Except(after).Any()&&after.Except(before).All(v=>canJoin&&v==other);
}
