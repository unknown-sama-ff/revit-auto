using System.Security.Cryptography;
using System.Text.Json;
using static RevitAutoV27.CompletenessAuditRules;

namespace RevitAutoV27;

internal sealed class VerticalContactBatch
{
    internal const int CurrentManifestVersion=2;
    internal sealed record Pair(long LowerId,long UpperId,string Kind="vertical");
    internal sealed record Manifest(string Hash,Pair[] Candidates);
    internal sealed record Row(Pair Pair,string Status,WallVerticalContact? Contact,WallSideContactRules.Proof? SideContact=null);
    internal sealed record Receipt(string Token,string ManifestHash,string DocumentIdentity,long Revision,int Total,int Next,
        bool Complete,string Status,Pair[] Unverified,WallVerticalContact[] Contacts,WallSideContactRules.Proof[] SideContacts)
    {
        public int ManifestVersion=>CurrentManifestVersion;
    }

    internal static Manifest Build(string identity,long revision,string? scope,IReadOnlyList<WallRow> walls,IReadOnlySet<long>? sideTargets=null)
    {
        var sorted=walls.OrderBy(w=>w.Id).ToArray();
        if(sorted.Select(w=>w.Id).Distinct().Count()!=sorted.Length) throw new ArgumentException("Duplicate wall.");
        List<Pair> pairs=[];
        foreach (var (lower,upper) in VerticalCandidates(sorted))
        {
            if(pairs.Count>=12000)throw new ArgumentException("Continuation manifest storage budget.");
            pairs.Add(new(lower.Id,upper.Id));
        }
        if(sideTargets is not null)
            foreach(var c in WallSideContactRules.Candidates(walls,sideTargets))
            {
                if(pairs.Count>=12000)throw new ArgumentException("Combined wall contact manifest budget.");
                pairs.Add(new(c.HostId,c.BranchId,"side"));
            }
        var candidates=pairs.OrderBy(p=>p.Kind=="vertical"?0:1).ThenBy(p=>p.LowerId).ThenBy(p=>p.UpperId).ToArray();
        var bytes=JsonSerializer.SerializeToUtf8Bytes(new { version=CurrentManifestVersion,identity,revision,scope,walls=sorted,candidates });
        return new(Convert.ToHexString(SHA256.HashData(bytes)),candidates);
    }

    private readonly string identity;
    private readonly long revision;
    private readonly Manifest manifest;
    private readonly List<Row> rows=[];
    private readonly DateTime created=DateTime.UtcNow;
    internal bool IsExpired => DateTime.UtcNow-created>TimeSpan.FromMinutes(15);
    internal string Token {get;}=Guid.NewGuid().ToString("N");
    internal VerticalContactBatch(string identity,long revision,Manifest m)
    {
        this.identity=identity; this.revision=revision; manifest=m with { Candidates=m.Candidates.ToArray() };
        if(m.Candidates.Distinct().Count()!=m.Candidates.Length)throw new ArgumentException("Duplicate candidate.");
    }

    internal Receipt Check(string id,long rev,Manifest m,string token,int offset,Func<Pair,Row> measure,Func<bool> expired)
    {
        Receipt Result(string status,bool valid)=>new(Token,manifest.Hash,identity,revision,manifest.Candidates.Length,rows.Count,
            valid&&rows.Count==manifest.Candidates.Length&&rows.All(r=>r.Status!="unknown"),status,
            rows.Where(r=>r.Status=="unknown").Select(r=>r.Pair).ToArray(),
            valid?rows.Where(r=>r.Contact is not null).Select(r=>r.Contact!).ToArray():[],
            valid?rows.Where(r=>r.SideContact is not null).Select(r=>r.SideContact!).ToArray():[]);
        if(IsExpired||id!=identity||rev!=revision||token!=Token||
            !string.Equals(m.Hash,manifest.Hash,StringComparison.Ordinal)||!m.Candidates.SequenceEqual(manifest.Candidates)||
            offset!=rows.Count)
            return Result("identity, revision, manifest, token or batch position mismatch",false);
        int measured=0;
        while(rows.Count<manifest.Candidates.Length&&measured<96&&!expired())
        {
            var p=manifest.Candidates[rows.Count];
            var row=measure(p);
            if(row.Pair!=p||row.Status is not ("contact" or "noncontact" or "unknown")||
                (row.Status=="contact" && (p.Kind=="vertical"
                    ? row.SideContact is not null||row.Contact is null||row.Contact.LowerWallId!=p.LowerId||row.Contact.UpperWallId!=p.UpperId
                    : p.Kind!="side"||row.Contact is not null||row.SideContact is null||row.SideContact.HostId!=p.LowerId||row.SideContact.BranchId!=p.UpperId))||
                (row.Status!="contact"&&(row.Contact is not null||row.SideContact is not null)))
                return Result("invalid or duplicate candidate result",false);
            rows.Add(row);measured++;
        }
        return Result(rows.Count<manifest.Candidates.Length?"more batches required":
            rows.Any(r=>r.Status=="unknown")?"one or more native contact results unverified":"complete",true);
    }
}


// Canonical native document identities survive distinct managed Document wrappers.
// This cache holds only immutable row evidence and cannot keep Revit objects alive.
internal sealed class VerticalContactBatchStore
{
    private const int MaxSessions = 8;
    private readonly Dictionary<string,VerticalContactBatch> sessions = new(StringComparer.Ordinal);
    private void Prune()
    {
        foreach(var key in sessions.Where(x=>x.Value.IsExpired).Select(x=>x.Key).ToArray())
            sessions.Remove(key);
    }
    internal VerticalContactBatch? Start(string identity,long revision,VerticalContactBatch.Manifest manifest)
    {
        lock(sessions)
        {
            Prune();
            if(!sessions.ContainsKey(identity)&&sessions.Count>=MaxSessions)return null;
            return sessions[identity]=new(identity,revision,manifest);
        }
    }
    internal VerticalContactBatch? Find(string identity)
    {
        lock(sessions)
        {
            Prune();
            return sessions.GetValueOrDefault(identity);
        }
    }
}
