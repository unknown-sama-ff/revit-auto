using RevitAutoV27;
using System.Text.Json;

internal static class Drawing040RulesTests
{
    internal static void Run(Action<string,Action> test)
    {
        JsonElement Projection(double[] right,double[] up,double[] spans)=>JsonSerializer.SerializeToElement(new {operationType="create_drawing_projection",name="Projection",viewFamilyTypeId=11,scale=20,originMm=new double[]{0,0,0},right,up,spanMm=spans});
        test("Drawing: orthogonal crop frame supports top and end elevations",()=>{
            Drawing040Rules.Validate(Projection([1,0,0],[0,1,0],[100,200,100]));
            Drawing040Rules.Validate(Projection([0,1,0],[0,0,1],[100,200,100]));
        });
        test("Drawing: native view-specific dimensions reject duplicate IDs and arbitrary axes",()=>{
            JsonElement Dimension(string axis,long[] ids)=>JsonSerializer.SerializeToElement(new{operationType="create_drawing_dimension",viewId="@view",sourceElementIds=ids,axis,start=new{xMm=0,yMm=0,zMm=0},end=new{xMm=50,yMm=0,zMm=0}});
            Drawing040Rules.ValidateDimension(Dimension("right",[30L]));
            foreach(var op in new[]{Dimension("depth",[30L]),Dimension("up",[30L,30L])}){
                try{Drawing040Rules.ValidateDimension(op);}catch(BridgeException){continue;}
                throw new Exception("Accepted an invalid native dimension operation.");
            }
        });
        test("Drawing: reject degenerate projection and crop",()=>{
            foreach(var p in new[]{Projection([1,0,0],[1,0,0],[100,200,100]),Projection([1,0,0],[0,0,1],[100,1,100]),Projection([1,0,0.1],[0,1,0],[100,100,100])}){
                try{Drawing040Rules.Validate(p);}catch(BridgeException){continue;}
                throw new Exception("Accepted an invalid view frame.");
            }
        });
    }
}