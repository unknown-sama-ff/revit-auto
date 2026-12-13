import test from 'node:test';
import assert from 'node:assert/strict';
import {planReviewedInlineAccessories as plan} from '../reviewed-accessory-batch.mjs';
const r={mepCurveId:1,symbolId:2,position:{xMm:0,yMm:0,zMm:0},evidenceRef:'schedule',systemType:'wet',symbolSystemType:'wet',portCount:2,faceToFaceMm:250,availableStockMm:1000,productStatus:'certified',productEvidence:'matched product sheet'};
test('reviewed native inline accessory with connected ends',()=>assert.equal(plan([r]).groups[0].operation.connectEnds,true));
test('duplicate locations rejected symmetrically',()=>assert.equal(plan([r,r]).holds.length,2));
test('coordination envelopes not certified',()=>assert.equal(plan([{...r,productStatus:'coordination'}]).holds[0].cause,'product_unverified'));
test('mixed systems and insufficient stock held',()=>assert.equal(plan([{...r,symbolSystemType:'air'},{...r,position:{...r.position,xMm:10},availableStockMm:200}]).holds.length,2));
