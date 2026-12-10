namespace RevitAutoV27;
internal static class MepGapPairRules {
 internal sealed record Port(long Owner,int Id,string Domain,string System,string Shape,double W,double H,double X,double Y,double Z,double Dx,double Dy,double Dz,bool Open=true);
 internal sealed record Pair(Port A,Port B,string Reason,double GapMm);
 // A geometry candidate never establishes the CAD relationship or permissions.
 internal static (double X,double Y,double Z)? Corner(Port a,Port b,double stockMm){
   if(!a.Open||!b.Open||a.Owner==b.Owner||a.Domain!=b.Domain||a.System!=b.System||
      string.IsNullOrWhiteSpace(a.System)||a.Shape!=b.Shape||
      Math.Abs(a.W-b.W)>.1||Math.Abs(a.H-b.H)>.1||
      !new[]{a.X,a.Y,a.Z,b.X,b.Y,b.Z,a.W,a.H,b.W,b.H,a.Dx,a.Dy,a.Dz,b.Dx,b.Dy,b.Dz,stockMm}.All(double.IsFinite)||
      Math.Min(Math.Min(a.W,a.H),Math.Min(b.W,b.H))<=0||stockMm<=0||
      Math.Abs(a.Dx*a.Dx+a.Dy*a.Dy+a.Dz*a.Dz-1)>1e-7||Math.Abs(b.Dx*b.Dx+b.Dy*b.Dy+b.Dz*b.Dz-1)>1e-7||
      Math.Abs(a.Dz)>1e-7||Math.Abs(b.Dz)>1e-7)return null;
   double x=b.X-a.X,y=b.Y-a.Y,z=b.Z-a.Z,dot=a.Dx*b.Dx+a.Dy*b.Dy;
   if(Math.Abs(dot)>.01745||Math.Abs(z)>.1||x*x+y*y>900000000)return null;
   double k=x*a.Dx+y*a.Dy,l=x*b.Dx+y*b.Dy,det=1-dot*dot;
   double sa=(k-dot*l)/det,sb=(dot*k-l)/det;
   if(sa<stockMm||sb<stockMm)return null;
   double ax=a.X+a.Dx*sa,ay=a.Y+a.Dy*sa;
   double bx=b.X+b.Dx*sb,by=b.Y+b.Dy*sb;
   return (ax-bx)*(ax-bx)+(ay-by)*(ay-by)+z*z<=.01?(ax,ay,a.Z):null;
 }
 internal static Pair[] Find(IReadOnlyList<Port> ports){
 if(ports.Count>2048||ports.Select(p=>(p.Owner,p.Id)).Distinct().Count()!=ports.Count)throw new ArgumentException("duplicate_port_or_scope_limit");
 static bool Valid(Port p)=>p.Open&&p.Owner>0&&p.Id>=0&&!string.IsNullOrWhiteSpace(p.System)&&!string.IsNullOrWhiteSpace(p.Domain)&&!string.IsNullOrWhiteSpace(p.Shape)&&p.W>0&&p.H>0&&new[]{p.W,p.H,p.X,p.Y,p.Z}.All(v=>Math.Abs(v)<1e9)&&Math.Abs(p.Dx*p.Dx+p.Dy*p.Dy+p.Dz*p.Dz-1)<1e-7;
 var s=ports.Where(Valid).OrderBy(p=>p.Owner).ThenBy(p=>p.Id).ToArray();var pairs=new List<Pair>();
 for(int i=0;i<s.Length;i++)for(int j=i+1;j<s.Length;j++){
 var a=s[i];var b=s[j];if(a.Owner==b.Owner||a.Domain!=b.Domain||a.System!=b.System||a.Shape!=b.Shape)continue;
 double x=b.X-a.X,y=b.Y-a.Y,z=b.Z-a.Z,g=Math.Sqrt(x*x+y*y+z*z);
 if(g<0.1||g>30000||a.Dx*b.Dx+a.Dy*b.Dy+a.Dz*b.Dz > -0.99985)continue;
 bool Faces(Port p,int sign){double t=x*p.Dx+y*p.Dy+z*p.Dz;double ex=x-t*p.Dx,ey=y-t*p.Dy,ez=z-t*p.Dz;return sign*t>=0.99985*g&&ex*ex+ey*ey+ez*ez<=25;}
 if(Faces(a,1)&&Faces(b,-1))pairs.Add(new(a,b,Math.Abs(a.W-b.W)<=0.1&&Math.Abs(a.H-b.H)<=0.1?"unique_exact":"transition_review",g));
 }
 var n=pairs.SelectMany(e=>new[]{e.A,e.B}).GroupBy(p=>p).ToDictionary(g=>g.Key,g=>g.Count());
 return pairs.Select(e=>n[e.A]==1&&n[e.B]==1?e:e with {Reason="ambiguous"}).ToArray();
 }
}
