import test from 'node:test';
import assert from 'node:assert/strict';
import {planDuctTerminalAdapter as plan} from '../duct-terminal-adapter-plan.mjs';
const x=xMm=>({xMm,yMm:0,zMm:0});
const port=(id,at,dir)=>({elementId:id,connectorId:0,systemTypeId:3,connected:false,domain:'DomainHvac',shape:'Rectangular',classification:'ExhaustAir',widthMm:300,heightMm:200,outward:[dir,0,0],point:x(at)});
const input=()=>({levelId:1,ductTypeId:2,systemTypeId:3,source:port(4,0,1),terminal:port(5,500,-1),points:[x(0),x(500)],minimumClearanceMm:2200,hardClashCount:0,openingRequired:false,cadVerified:true,wholeEnvelopeVerified:true,minimumStraightMm:30,measuredTakeoutsMm:[0,0]});
test('direct route requires two physical joins',()=>assert.deepEqual(plan(input()).operations.map(x=>x.operationType),['create_duct','connect_elements','connect_elements']));
test('different aperture requires measured independent transition span',()=>{const q=input();q.terminal.widthMm=500;assert.equal(plan(q).status,'hold');q.transition={measuredLengthMm:150,nativeTypeVerified:true};assert.equal(plan(q).status,'hold');q.points[1]=x(350);assert.equal(plan(q).operations.at(-1).fittingType,'transition');});
test('no clearance, geometry evidence, valid receiver or length: no operations',()=>{for(const patch of [{minimumClearanceMm:2199},{wholeEnvelopeVerified:false},{openingRequired:true},{terminal:{...input().terminal,connected:true}},{minimumStraightMm:501}])assert.deepEqual(plan({...input(),...patch}).operations,[]);});
