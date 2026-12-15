const { test } = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const fs = require('node:fs');
const vm = require('node:vm');
const compiled = ts.transpileModule(fs.readFileSync(__dirname + '/../src/touch-activation.ts', 'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
const scope = {exports:{}};vm.runInNewContext(compiled,scope);
const {TouchActivation} = scope.exports;
function tap(g, time, key='lock', action='Unlock', x=20) {g.begin(1,key,action,x,20,time);return g.end(1,action,x,20,time+40);}
test('one touch does nothing; two taps on the same action activate once',()=>{const g=new TouchActivation();assert.equal(tap(g,0),'armed');assert.equal(tap(g,200),'activate');assert.equal(tap(g,400),'armed');});
test('slow taps, different hotspots, and changed actions do not confirm',()=>{const g=new TouchActivation();assert.equal(tap(g,0),'armed');assert.equal(tap(g,900),'armed');assert.equal(tap(g,1000,'trunk','Open trunk'),'armed');assert.equal(tap(g,1100,'trunk','Close trunk'),'armed');});
test('swiping away and back cancels the pending command',()=>{const g=new TouchActivation();tap(g,0);g.begin(1,'lock','Unlock',20,20,100);g.move(1,80,20);assert.equal(g.end(1,'Unlock',20,20,150),'ignore');assert.equal(tap(g,200),'armed');});
test('cancel, long press, multitouch and large displacement never activate',()=>{const g=new TouchActivation();tap(g,0);g.cancel();assert.equal(tap(g,100),'armed');g.begin(1,'lock','Unlock',20,20,200);assert.equal(g.end(1,'Unlock',20,20,800),'ignore');tap(g,900);g.begin(1,'lock','Unlock',20,20,1000);g.begin(2,'lock','Unlock',20,20,1010);assert.equal(g.end(1,'Unlock',20,20,1030),'ignore');tap(g,1100);assert.equal(tap(g,1200,'lock','Unlock',100),'armed');});

// Exercise the actual hotspot event wiring without a car or Home Assistant connection.
function hotspots() {
 class Element extends EventTarget {
  style={};classList={toggle(){},contains(){return true;}};
  setAttribute(){} append(){} appendChild(x){return x;}remove(){}
 }
 const win=new EventTarget(), container=new Element();let count=0;
 const code=ts.transpileModule(fs.readFileSync(__dirname+'/../src/hotspots.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
 const context={exports:{},require:n=>n==='three'?require('three'):{TouchActivation},document:{createElementNS:()=>new Element()},window:win,performance,setTimeout,clearTimeout};
 vm.runInNewContext(code,context);
 const view=context.exports.createHotspots({container,items:[{key:'lock',label:()=> 'Unlock',onToggle:()=>count++}]});
 const hit=view.entries[0].hit;
 function fire(type, extra={}) {const e=new Event(type);Object.assign(e,{pointerType:'touch',pointerId:1,isPrimary:true,clientX:20,clientY:20,...extra});hit.dispatchEvent(e);}
 return {fire,view,win,count:()=>count};
}
test('touch click and Safari compatibility click cannot bypass double tap',()=>{const h=hotspots();h.fire('pointerdown');h.fire('pointerup');h.fire('click');h.fire('click',{pointerType:undefined});assert.equal(h.count(),0);h.fire('pointerdown');h.fire('pointerup');h.fire('click');assert.equal(h.count(),1);h.view.dispose();});
test('desktop clicks still activate immediately',()=>{const h=hotspots();h.fire('pointerdown',{pointerType:'mouse'});h.fire('pointerup',{pointerType:'mouse'});h.fire('click',{pointerType:'mouse'});assert.equal(h.count(),1);h.view.dispose();});
test('page scrolling or pointer cancellation disarms a hotspot',()=>{const h=hotspots();h.fire('pointerdown');h.fire('pointerup');h.win.dispatchEvent(new Event('scroll'));h.fire('pointerdown');h.fire('pointerup');assert.equal(h.count(),0);h.fire('pointercancel');h.fire('pointerdown');h.fire('pointerup');assert.equal(h.count(),0);h.view.dispose();});
