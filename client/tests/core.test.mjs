import {createRequire} from 'node:module';
import {test} from 'node:test';
import assert from 'node:assert/strict';
const core=createRequire(import.meta.url)('../src/core.js');
test('timestamps',()=>{assert.equal(core.time('1:02.5'),62500);assert.equal(core.time('0'),0);for(const s of ['','-1','1:60','x','1:2:3:4'])assert.throws(()=>core.time(s));});
test('request range',()=>{assert.equal(core.request('url','1','2','audio',false).end_ms,2000);assert.throws(()=>core.request('url','2','1','audio',false));});
