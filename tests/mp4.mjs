import {readFileSync, writeFileSync, mkdtempSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

test('Cancellation removes empty output but preserves committed files and reports denied deletion', async () => {
  const context = vm.createContext({});
  vm.runInContext(readFileSync(new URL('../src/download.js', import.meta.url),'utf8'), context);
  let size = 0, aborted = 0, removed = 0;
  const writable = {abort:async()=>{aborted++;}};
  const directory = {getFileHandle:async()=>({getFile:async()=>({size})}),removeEntry:async()=>{removed++;}};
  await context.cleanupDownloadFile(writable,directory,'episode.mp4');
  assert.equal(aborted,1); assert.equal(removed,1);
  size = 1024;
  await context.cleanupDownloadFile(writable,directory,'episode.mp4');
  assert.equal(removed,1);
  size = 0;
  await context.cleanupDownloadFile({abort:async()=>{throw Error('already aborted');}},directory,'episode.mp4');
  assert.equal(removed,2);
  directory.removeEntry = async()=>{throw Error('permission denied');};
  await assert.rejects(context.cleanupDownloadFile(writable,directory,'episode.mp4'),/permission denied/);
  directory.getFileHandle = async()=>{const error=Error('missing');error.name='NotFoundError';throw error;};
  await context.cleanupDownloadFile(writable,directory,'episode.mp4');
});

test('Two TS segments produce one MP4 with audio, video and a finite duration', () => {
  const context = {TextEncoder, TextDecoder, Uint8Array, DataView, window:{BigInt}};
  vm.createContext(context);
  const vendor = readFileSync(new URL('../vendor/mux-mp4.min.js', import.meta.url), 'utf8');
  vm.runInContext(`const module={exports:{}}; const exports=module.exports; const require=()=>window; ${vendor}; const muxmp4=module.exports;` + readFileSync(new URL('../src/download.js', import.meta.url),'utf8'), context);
  const muxer = vm.runInContext('new muxmp4.Transmuxer({remux:true})', context);
  const chunks = []; let init;
  muxer.on('data', part => {
    if (!init) { init = part.initSegment; context.setDownloadDuration(init,2); chunks.push(init); }
    chunks.push(part.data);
  });
  for (const number of ['00','01']) {
    muxer.push(new Uint8Array(readFileSync(new URL(`./fixtures/sample-${number}.ts`, import.meta.url)))); muxer.flush();
  }
  muxer.dispose();
  assert.equal(chunks.length,3);
  assert.equal(Buffer.from(init.subarray(4,8)).toString(),'ftyp');
  const tracks = vm.runInContext('muxmp4.probe.tracks',context)(init);
  assert.deepEqual(Array.from(tracks,t=>t.type).sort(),['audio','video']);
  const movie = Buffer.from(init); const mvhd = movie.indexOf('mvhd');
  assert.equal(movie.readUInt32BE(mvhd+20)/movie.readUInt32BE(mvhd+16),2);
  assert.ok(chunks.slice(1).every(part=>Buffer.from(part.subarray(4,8)).toString()==='moof'));
  if (process.env.DUBTV_MP4_TEST_OUTPUT) writeFileSync(process.env.DUBTV_MP4_TEST_OUTPUT,Buffer.concat(chunks.map(part=>Buffer.from(part))));
});

function transmuxContext() {
  const context = {TextEncoder, TextDecoder, Uint8Array, DataView, window:{BigInt}};
  vm.createContext(context);
  vm.runInContext(`const module={exports:{}}; const exports=module.exports; const require=()=>window; ${readFileSync(new URL('../vendor/mux-mp4.min.js', import.meta.url),'utf8')}; var muxmp4=module.exports;` + readFileSync(new URL('../src/download.js', import.meta.url),'utf8'), context);
  return context;
}
// The same steps as run(): one transmuxer per run of kept segments, the first init segment only.
function assemble(context, plan) {
  const parts = []; let init, muxer;
  for (let i = 0; i < plan.keep.length; i++) {
    if (!plan.keep[i]) { muxer?.dispose(); muxer = undefined; continue; }
    if (!muxer) {
      muxer = new context.muxmp4.Transmuxer({remux:true, baseMediaDecodeTime:Math.round(plan.starts[i]*90000)});
      muxer.on('data', part => { if (!init) { context.setDownloadDuration(part.initSegment, plan.duration); init = context.addDownloadChapters(part.initSegment, plan.chapters); parts.push(init); } parts.push(part.data); });
    }
    muxer.push(new Uint8Array(readFileSync(new URL(`./fixtures/sample-0${i}.ts`, import.meta.url)))); muxer.flush();
  }
  muxer?.dispose();
  return Buffer.concat(parts.map(part => Buffer.from(part)));
}
const ffprobe = spawnSync('ffprobe', ['-version']).status === 0;
function probe(buffer, args) {
  const file = join(mkdtempSync(join(tmpdir(), 'dubtv-')), 'out.mp4'); writeFileSync(file, buffer);
  const result = spawnSync('ffprobe', ['-v','error',...args,'-of','json',file], {encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
}

test('Skip plan follows the site marks and cuts whole segments only', () => {
  const {downloadSkipPlan} = transmuxContext();
  const durations = Array(10).fill(9);
  const plain = (value) => JSON.parse(JSON.stringify(value));
  // OP 10–100 s: segments 18–90 lie inside, the edge segments 9–18 and 90–99 keep the episode.
  let plan = plain(downloadSkipPlan({introStart:10, introEnd:100, outroStart:null, outroEnd:null}, durations, {cutOpening:true}));
  assert.deepEqual(plan.keep, [true,true,false,false,false,false,false,false,false,false].map((_,i) => i < 2 || i > 9));
  plan = plain(downloadSkipPlan({introStart:10, introEnd:50, outroStart:70, outroEnd:95}, durations, {cutOpening:true, cutEnding:true, marks:true}));
  assert.deepEqual(plan.keep, [true,true,false,false,false,true,true,true,false,false]);
  assert.equal(plan.duration, 45); assert.deepEqual(plan.starts.slice(5,8), [18,27,36]);
  assert.deepEqual(plan.chapters, [], 'removed OP and ED need no chapters');
  plan = plain(downloadSkipPlan({introStart:10, introEnd:50, outroStart:70, outroEnd:95}, durations, {marks:true}));
  assert.deepEqual(plan.chapters, [{time:0,title:'Серия'},{time:10,title:'Опенинг'},{time:50,title:'Серия'},{time:70,title:'Эндинг'}]);
  assert.ok(plan.keep.every(Boolean));
  plan = plain(downloadSkipPlan({introStart:0, introEnd:30, outroStart:null, outroEnd:'x'}, durations, {cutOpening:true, marks:true}));
  assert.deepEqual(plan.chapters, []); assert.deepEqual(plan.keep.slice(0,4), [false,false,false,true]); assert.equal(plan.starts[3], 0);
  plan = plain(downloadSkipPlan({introStart:50, introEnd:40, outroStart:200, outroEnd:300}, durations, {cutOpening:true, cutEnding:true, marks:true}));
  assert.ok(plan.keep.every(Boolean)); assert.deepEqual(plan.chapters, [], 'broken or out-of-range marks are ignored');
});

test('A cut segment leaves a continuous MP4 timeline and chapters are readable', {skip:!ffprobe && 'ffprobe is not installed'}, () => {
  const context = transmuxContext();
  const cut = context.downloadSkipPlan({introStart:.9, introEnd:1.95}, [1,1,1], {cutOpening:true});
  const media = probe(assemble(context, cut), ['-show_entries','format=duration:packet=pts_time,stream_index']);
  assert.ok(Math.abs(Number(media.format.duration) - 2) < .15, media.format.duration);
  const video = media.packets.filter(p => p.stream_index === 0).map(p => Number(p.pts_time)).sort((a,b) => a-b);
  assert.ok(video.every((time,i) => i === 0 || time - video[i-1] < .05), 'no gap where the segment was removed');
  const marked = context.downloadSkipPlan({introStart:1, introEnd:1.5}, [1,1,1], {marks:true});
  const chapters = probe(assemble(context, marked), ['-show_chapters']).chapters.map(c => [Number(c.start_time), c.tags.title]);
  assert.deepEqual(chapters, [[0,'Серия'],[1,'Опенинг'],[1.5,'Серия']]);
});
