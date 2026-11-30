function readDownloadRelease(doc, pathname) {
  const slug = pathname.match(/^\/release\/([a-z0-9-]+)\/?$/)?.[1];
  if (!slug) return;
  for (const item of pageObjects(doc)) {
    if (item.slug !== slug || typeof item.titleRu !== 'string' || !Array.isArray(item.episodes)) continue;
    if(item.isLicensed===true)return;
    const episodes = item.episodes.filter(e => Number.isSafeInteger(e?.episodeNumber) && e.episodeNumber > 0 && (typeof e.videoUrlM3u8 === 'string' && e.videoUrlM3u8.trim() || e.hasVideo===true&&typeof e.id==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(e.id)));
    if (episodes.length) return {title: item.titleRu, episodes: episodes.sort((a,b) => a.episodeNumber-b.episodeNumber)};
  }
}

function downloadUrl(value, base) {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Неподдерживаемый адрес видео.');
  return url.href;
}

async function downloadEpisodeUrl(episode, signal) {
  signal.throwIfAborted();
  if(typeof episode.videoUrlM3u8==='string'&&episode.videoUrlM3u8.trim())return downloadUrl(episode.videoUrlM3u8,location.href);
  if(episode.hasVideo!==true||typeof episode.id!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(episode.id))throw Error('Не удалось определить серию для скачивания.');
  const controller=new AbortController(),cancel=()=>controller.abort();
  signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();
  const timer=setTimeout(cancel,10000);
  try{
    const response=await fetch('/api/episodes/'+encodeURIComponent(episode.id)+'/stream',{credentials:'same-origin',cache:'no-store',signal:controller.signal});
    const data=await response.json().catch(()=>({}));
    controller.signal.throwIfAborted();
    if(!response.ok)throw Error(typeof data.error==='string'?data.error.slice(0,300):`Ошибка сервера: ${response.status}.`);
    if(typeof data.url!=='string'||!data.url.trim())throw Error('Сервер не вернул ссылку на видео.');
    return downloadUrl(data.url,location.href);
  }finally{clearTimeout(timer);signal.removeEventListener('abort',cancel);}
}

function parseDownloadPlaylist(text, url) {
  const lines = text.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw new Error('Сервер не вернул видеоплейлист.');
  // shortcut: support unencrypted MPEG-TS VOD only; other HLS formats need separate handling.
  if (lines.some(line => /^#EXT-X-(?:MAP:|BYTERANGE:|DISCONTINUITY(?:$|:)|I-FRAMES-ONLY)/.test(line)
    || (line.startsWith('#EXT-X-KEY:') && !/^#EXT-X-KEY:METHOD=NONE\s*$/.test(line))
    || (line.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/.test(line) && /URI=/.test(line)))) {
    throw new Error('Этот формат HLS пока не поддерживается для скачивания.');
  }
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
    const height = Number(lines[i].match(/RESOLUTION=\d+x(\d+)/)?.[1]);
    if (!height || !lines[i+1] || lines[i+1].startsWith('#')) throw new Error('Не удалось определить качество видео.');
    variants.push({height, url: downloadUrl(lines[++i], url)});
  }
  if (variants.length) return {variants: variants.sort((a,b) => b.height-a.height)};
  const segments = lines.filter(line => !line.startsWith('#')).map(line => downloadUrl(line, url));
  const durations = lines.filter(line => line.startsWith('#EXTINF:')).map(line => Number(line.slice(8).split(',')[0]));
  if (!lines.includes('#EXT-X-ENDLIST') || !segments.length || segments.length > 10000 || durations.length !== segments.length) {
    throw new Error('Нужен завершённый плейлист серии.');
  }
  const duration = durations.reduce((total,value) => total + value, 0);
  if (!Number.isFinite(duration) || duration <= 0 || durations.some(value => !(value >= 0))) throw new Error('Не удалось определить длительность серии.');
  return {segments, durations, duration};
}

// The site player's fields: seconds of the video, null when the episode is not marked.
function downloadSkipPlan(episode, durations, choice) {
  const total = durations.reduce((sum,value) => sum + value, 0);
  const seconds = value => value === null || value === undefined || value === '' ? NaN : Number(value);
  const range = (from, to) => { const start = seconds(from), end = seconds(to); return start >= 0 && start < end && start < total ? {start, end:end >= total - 1 ? Infinity : end, removed:false} : null; };
  const opening = range(episode.introStart, episode.introEnd), ending = range(episode.outroStart, episode.outroEnd);
  // Whole HLS segments only: packets are copied without re-encoding, so up to one segment of OP/ED may stay at each edge, but the episode keeps every frame.
  const cuts = [], starts = [], keep = []; let at = 0, kept = 0;
  for (const value of durations) {
    const start = at, end = at += value;
    const hit = [choice.cutOpening && opening, choice.cutEnding && ending].find(r => r && start >= r.start - .05 && end <= r.end + .05);
    starts.push(kept); keep.push(!hit);
    if (!hit) { kept += value; continue; }
    hit.removed = true;
    const last = cuts.at(-1);
    if (last && Math.abs(last[1] - start) < 1e-6) last[1] = end; else cuts.push([start, end]);
  }
  // Time after the cuts; a moment inside a cut lands on the cut's start.
  const squeeze = time => { let shift = 0; for (const [a,b] of cuts) { if (time >= b) shift += b - a; else if (time > a) return a - shift; } return time - shift; };
  const chapters = [];
  if (choice.marks) for (const [r,title] of [[opening,'Опенинг'],[ending,'Эндинг']]) {
    if (!r || r.removed) continue;
    chapters.push({time:squeeze(r.start), title});
    if (r.end < Infinity) chapters.push({time:squeeze(r.end), title:'Серия'});
  }
  chapters.sort((a,b) => a.time - b.time);
  if (chapters.length && chapters[0].time > 0) chapters.unshift({time:0, title:'Серия'});
  return {keep, starts, duration:kept, chapters};
}

// Nero chapters (moov/udta/chpl, version 1, start times in 100 ns): mpv, VLC, MPC-HC and ffprobe read them.
function addDownloadChapters(init, chapters) {
  if (!chapters.length) return init;
  const encoder = new TextEncoder(), titles = chapters.map(c => encoder.encode(c.title));
  const view = new DataView(init.buffer, init.byteOffset, init.byteLength);
  let moov = 0;
  while (moov + 8 <= init.length && String.fromCharCode(...init.subarray(moov+4, moov+8)) !== 'moov') {
    const size = view.getUint32(moov); if (size < 8) break; moov += size;
  }
  if (moov + 8 > init.length) throw new Error('Некорректный заголовок MP4.');
  const end = moov + view.getUint32(moov), added = 16 + 9 + titles.reduce((n,t) => n + 9 + t.length, 0);
  const output = new Uint8Array(init.length + added), out = new DataView(output.buffer);
  output.set(init.subarray(0, end)); output.set(init.subarray(end), end + added);
  out.setUint32(moov, end - moov + added);
  out.setUint32(end, added); output.set(encoder.encode('udta'), end+4); out.setUint32(end+8, added-8); output.set(encoder.encode('chpl'), end+12);
  let at = end + 16; output[at] = 1; output[at+8] = chapters.length; at += 9;
  chapters.forEach((c,i) => { out.setBigUint64(at, BigInt(Math.round(c.time*1e7))); output[at+8] = titles[i].length; output.set(titles[i], at+9); at += 9 + titles[i].length; });
  return output;
}

async function downloadRead(url, signal, text = false, limit = 32 * 1024 * 1024) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener('abort', cancel, {once:true});
  if (signal.aborted) cancel();
  const timer = setTimeout(cancel, 45000);
  try {
    const response = await fetch(url, {signal:controller.signal, credentials:'omit', cache:'no-store'});
    if (!response.ok) throw new Error(`Ошибка сервера: ${response.status}.`);
    const reader = response.body.getReader();
    const chunks = []; let size = 0;
    try {
      while (true) {
        const {value, done} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw new Error('Лимит памяти достигнут. Выберите меньшее качество или скачайте на ПК в папку.');
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    if (text) return new TextDecoder().decode(bytes);
    if (!size || size % 188 || bytes[0] !== 0x47 || (size > 188 && bytes[188] !== 0x47)) throw new Error('Фрагмент не является MPEG-TS видео.');
    return bytes;
  } catch (error) {
    if (controller.signal.aborted && !signal.aborted) throw new Error('Сервер не ответил за 45 секунд. Попробуйте снова.');
    throw error;
  } finally {
    clearTimeout(timer); signal.removeEventListener('abort', cancel);
  }
}

function setDownloadDuration(init, duration) {
  const view = new DataView(init.buffer, init.byteOffset, init.byteLength);
  let movieScale = 90000;
  function walk(start, end) {
    for (let offset = start; offset < end;) {
      const size = view.getUint32(offset);
      if (size < 8 || offset + size > end) throw new Error('Некорректный заголовок MP4.');
      const type = String.fromCharCode(...init.subarray(offset+4, offset+8));
      if (['moov','trak','mdia'].includes(type)) walk(offset+8, offset+size);
      else if (['mvhd','mdhd','tkhd'].includes(type)) {
        if (init[offset+8] !== 0) throw new Error('Неподдерживаемый заголовок MP4.');
        const scale = type === 'tkhd' ? movieScale : view.getUint32(offset+20);
        if (type === 'mvhd') movieScale = scale;
        // The muxer writes an indefinite duration; an offline file needs the playlist's actual duration.
        view.setUint32(offset + (type === 'tkhd' ? 28 : 24), Math.round(duration * scale));
      }
      offset += size;
    }
  }
  walk(0, init.length);
}

function currentDownloadEpisode(release) {
  const current = currentEpisodeLabel();
  return current ? release.episodes.find(e => e.episodeNumber === Number(current.match(/\d+/)[0]))
    : release.episodes.length === 1 ? release.episodes[0] : undefined;
}

async function cleanupDownloadFile(writable, directory, name) {
  if (writable) { try { await writable.abort(); } catch { /* A completed stream cannot be aborted. */ } }
  if (!directory || !name) return;
  try {
    const file = await directory.getFileHandle(name);
    // Writes become visible only on close; preserve files completed before cancellation.
    if ((await file.getFile()).size === 0) await directory.removeEntry(name);
  } catch (error) { if (error.name !== 'NotFoundError') throw error; }
}

function downloadCacheWorker() {
  let access, offset=0;
  self.onmessage=async({data})=>{
    try {
      if(data.action==='open')access=await data.file.createSyncAccessHandle();
      if(data.action==='write'){
        let written=0;
        while(written<data.bytes.length){const count=access.write(data.bytes.subarray(written),{at:offset});if(!count)throw Error('Не удалось записать видео.');written+=count;offset+=count;}
      }
      if(data.action==='close'){access.flush();access.close();access=undefined;}
      if(data.action==='abort'){access?.close();access=undefined;}
      self.postMessage({ok:true});
    }catch(error){self.postMessage({error:error.message});}
  };
}

function openDownloadDatabase() {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open('dubtv-plus-downloads',1);let settled=false;
    const timer=setTimeout(()=>{settled=true;reject(Error('Хранилище не ответило за 10 секунд.'));},10000);
    request.onupgradeneeded=()=>request.result.createObjectStore('parts');
    request.onsuccess=()=>{clearTimeout(timer);if(settled){request.result.close();return;}settled=true;resolve(request.result);};
    request.onerror=()=>{clearTimeout(timer);settled=true;reject(request.error);};
    request.onblocked=()=>{clearTimeout(timer);settled=true;reject(Error('Хранилище занято другой вкладкой.'));};
  });
}

async function cleanupDownloadCaches() {
  // A live owner holds its lock until removal; closing a tab releases the lock automatically.
  // shortcut: without Web Locks, skip orphan recovery; add leases if older browsers need it.
  if(typeof navigator.locks?.request!=='function')return;
  const ids=new Set(),uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
  let directory,db;const errors=[];
  try{
    try{directory=await(await navigator.storage.getDirectory()).getDirectoryHandle('dubtv-plus-downloads');for await(const name of directory.keys())if(name.endsWith('.mp4')&&uuid.test(name.slice(0,-4)))ids.add(name.slice(0,-4));}
    catch(error){if(error.name!=='NotFoundError'&&typeof navigator.storage?.getDirectory==='function')errors.push(error);}
    try{db=await openDownloadDatabase();const keys=await new Promise((resolve,reject)=>{const tx=db.transaction('parts'),request=tx.objectStore('parts').getAllKeys();tx.oncomplete=()=>resolve(request.result);tx.onabort=()=>reject(tx.error);});for(const key of keys)if(Array.isArray(key)&&uuid.test(key[0]))ids.add(key[0]);}
    catch(error){errors.push(error);}
    for(const id of ids)await navigator.locks.request('dubtv-plus-download:'+id,{ifAvailable:true},async lock=>{
      if(!lock)return;
      if(directory)try{await directory.removeEntry(id+'.mp4');}catch(error){if(error.name!=='NotFoundError')errors.push(error);}
      if(db)try{await new Promise((resolve,reject)=>{const tx=db.transaction('parts','readwrite');tx.objectStore('parts').delete(IDBKeyRange.bound([id,0],[id,Number.MAX_SAFE_INTEGER]));tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});}catch(error){errors.push(error);}
    });
  }finally{db?.close();}
  if(errors.length)throw Error(errors.map(error=>error.message).join(' '));
}

async function createDownloadDatabaseCache(id) {
  const db=await openDownloadDatabase();
  db.onversionchange=()=>db.close();
  const range=IDBKeyRange.bound([id,0],[id,Number.MAX_SAFE_INTEGER]);
  function transact(mode,action){
    return new Promise((resolve,reject)=>{
      const tx=db.transaction('parts',mode);let request;
      tx.oncomplete=()=>resolve(request?.result);
      tx.onabort=()=>reject(tx.error??Error('Не удалось записать временное видео.'));
      try{request=action(tx.objectStore('parts'));}catch(error){tx.abort();reject(error);}
    });
  }
  try{await transact('readwrite',store=>{store.put(new Uint8Array(0),[id,-1]);return store.delete([id,-1]);});}
  catch(error){db.close();throw error;}
  const sizes=[];let queue=Promise.resolve(),closing=false,removal;
  const enqueue=action=>{const response=queue.then(action);queue=response.catch(()=>{});return response;};
  return {
    kind:'indexeddb',
    // Safari can return stored Blobs with the right size but unreadable contents; store a byte snapshot instead.
    write(bytes){if(closing)throw Error('Загрузка уже закрыта.');const part=bytes.slice();return enqueue(async()=>{await transact('readwrite',store=>store.put(part,[id,sizes.length]));sizes.push(part.byteLength);});},
    finish(){if(closing)throw Error('Загрузка уже закрыта.');return enqueue(async()=>{
      const parts=[];
      // Read each known key so a bulk result cannot silently omit the first fragment.
      for(let index=0;index<sizes.length;index++){
        const part=await transact('readonly',store=>store.get([id,index]));
        if(!(part instanceof Uint8Array)||part.byteLength!==sizes[index])throw Error(`IndexedDB: фрагмент ${index+1} из ${sizes.length}: ожидалось ${sizes[index]} байт, прочитано ${part?.byteLength??0}.`);
        parts.push(new Blob([part]));
      }
      // An empty byte prefix avoids Safari dropping the first Blob during assembly.
      const expected=sizes.reduce((total,size)=>total+size,0),output=new Blob([new Uint8Array(0),...parts],{type:'video/mp4'});
      if(output.size!==expected)throw Error(`IndexedDB: прочитано ${parts.length} фрагментов (${expected} байт), после сборки ${output.size} байт.`);
      return output;
    });},
    remove(){closing=true;return removal??=enqueue(()=>transact('readwrite',store=>store.delete(range))).finally(()=>db.close());},
  };
}

async function createDownloadCache(onUnavailable=()=>{}) {
  const id=crypto.randomUUID();let unlock;
  if(typeof navigator.locks?.request==='function'){
    try{unlock=await new Promise((resolve,reject)=>{navigator.locks.request('dubtv-plus-download:'+id,()=>new Promise(release=>resolve(release))).catch(reject);});}
    catch(error){onUnavailable(error.message);return;}
  }
  try{
    const cache=await createDownloadCacheStorage(id,onUnavailable);
    if(!cache){unlock?.();return;}
    const remove=cache.remove;let removal;
    cache.remove=()=>removal??=Promise.resolve().then(()=>remove()).finally(()=>unlock?.());
    return cache;
  }catch(error){unlock?.();throw error;}
}

async function createDownloadCacheStorage(id,onUnavailable) {
  const errors=[],firstSize=2*1024*1024,expected=firstSize+65536;
  for(const [label,create] of [['Файлы',createDownloadFileCache],['База',createDownloadDatabaseCache]]){
    let probe;
    try{
      // Verify the first append and exported bytes before committing a whole episode to this backend.
      probe=await create(id);
      await probe.write(new Uint8Array(firstSize).fill(0x47));
      await probe.write(new Uint8Array(65536).fill(0xa5));
      const bytes=new Uint8Array(await(await probe.finish()).arrayBuffer());
      if(bytes.length!==expected||!bytes.every((byte,index)=>byte===(index<firstSize?0x47:0xa5)))throw Error(`Проверка записи: ожидалось ${expected} байт, прочитано ${bytes.length}; данные не совпадают.`);
      await probe.remove();probe=undefined;
      return await create(id);
    }catch(error){
      try{await probe?.remove();}catch(cleanup){errors.push(`${label}: очистка: ${cleanup.message}.`);}
      errors.push(`${label}: ${error.name}: ${error.message}.`);
    }
  }
  onUnavailable(errors.join(' '));
}

async function createDownloadFileCache(id) {
  let directory, name, worker, writable, workerURL;
  try {
    if(typeof navigator.storage?.getDirectory!=='function')throw Error('API временных файлов недоступен.');
    directory=await (await navigator.storage.getDirectory()).getDirectoryHandle('dubtv-plus-downloads',{create:true});
    name=id+'.mp4';
    const file=await directory.getFileHandle(name,{create:true});
    if(typeof file.createWritable==='function')writable=await file.createWritable();
    else {
      workerURL=URL.createObjectURL(new Blob([`(${downloadCacheWorker.toString()})()`],{type:'text/javascript'}));
      worker=new Worker(workerURL);
      let queue=Promise.resolve(),workerError;
      const send=data=>{
        const response=queue.then(()=>new Promise((resolve,reject)=>{
          if(workerError){reject(workerError);return;}
          worker.onmessage=({data:reply})=>reply.ok?resolve():reject(Error(reply.error));
          worker.onerror=event=>{workerError=Error(event.message||'Не удалось записать временный файл.');reject(workerError);};
          worker.postMessage(data);
        }));
        queue=response.catch(()=>{});return response;
      };
      await send({action:'open',file});
      writable={write:bytes=>send({action:'write',bytes}),close:()=>send({action:'close'}),abort:()=>send({action:'abort'})};
    }
    let closed=false;
    return {
      kind:'filesystem',
      write:bytes=>writable.write(bytes),
      async finish(){await writable.close();closed=true;const completed=await file.getFile();return completed.slice(0,completed.size,'video/mp4');},
      async remove(){if(!closed){try{await writable.abort();}catch{/* Always remove the temporary file, including after a failed write. */}finally{closed=true;}}worker?.terminate();await directory.removeEntry(name);},
    };
  }catch(error){
    worker?.terminate();if(directory&&name)try{await directory.removeEntry(name);}catch{/* Private storage may be unavailable. */}
    throw error;
  }finally{if(workerURL)URL.revokeObjectURL(workerURL);}
}

function createDownloadTools(panel, reveal) {
  const progressMarkup = '<section class="dtvp-transfer" hidden><div class="dtvp-transfer-heading"><strong data-episode></strong><span data-queue></span></div><div class="dtvp-transfer-details"><span data-quality></span><span data-size></span></div><div class="dtvp-transfer-meter"><progress max="100" aria-label="Загрузка текущей серии"></progress><span data-percent>—</span></div></section>';
  const tip = (id, label) => `<button type="button" class="dtvp-tip" aria-controls="${id}" aria-expanded="false" aria-label="${label}">?</button>`;
  const view = document.createElement('div');
  view.id = 'dubtv-plus-download';
  view.innerHTML = '<div class="dtvp-subtabs" role="tablist" aria-label="Загрузки"><button type="button" role="tab" id="dtvp-sub-download" aria-controls="dtvp-sub-download-panel" aria-selected="true">Скачать</button><button type="button" role="tab" id="dtvp-sub-queue" aria-controls="dtvp-sub-queue-panel" aria-selected="false" tabindex="-1">Очередь<span data-badge hidden></span></button></div>'
    + '<form id="dtvp-sub-download-panel" role="tabpanel" aria-labelledby="dtvp-sub-download"><p data-away hidden>Откройте страницу тайтла, чтобы выбрать серии.</p><div data-picker><p data-title></p><div class="dtvp-download-grid"><div><label class="dtvp-field">Качество<select name="quality"><option value="max">Макс</option><option value="1080">1080p</option><option value="720">720p</option><option value="480">480p</option></select></label><fieldset class="dtvp-skip"><legend>Опенинг и эндинг ' + tip('dtvp-skip-help', 'Как отмечается и вырезается опенинг и эндинг') + '</legend><div id="dtvp-skip-help" class="dtvp-bubble" hidden><ul><li><b>Отметить главами</b> — ничего не удаляет, только добавляет главы «Опенинг» и «Эндинг» (видны в mpv, VLC, MPC-HC).</li><li><b>Вырезать опенинг</b> — убирает опенинг из файла.</li><li><b>Вырезать эндинг</b> — убирает эндинг из файла.</li></ul><p>Режется без перекодирования, поэтому по краям может остаться до 10 секунд. Работает, где сайт разметил опенинг и эндинг; стрелка в плеере качает с этими же настройками.</p></div><label><input type="checkbox" name="marks">Отметить главами</label><label><input type="checkbox" name="cutOpening">Вырезать опенинг</label><label><input type="checkbox" name="cutEnding">Вырезать эндинг</label></fieldset></div><fieldset class="dtvp-episodes"><legend>Серии</legend><div class="dtvp-episode-tools"><span data-count></span><button type="button" data-all>Все</button><button type="button" data-none>Снять</button></div><div class="dtvp-episode-list"></div></fieldset></div><div class="dtvp-actions">' + tip('dtvp-download-help', 'Как сохраняются серии') + '<button type="submit" class="dtvp-primary">Скачать</button><small id="dtvp-download-help" class="dtvp-bubble" hidden>MP4 · Серии качаются по одной. Во время загрузки можно добавлять серии и закрыть настройки: прогресс виден в углу. На ПК — в выбранную папку. В Safari каждую серию нужно сохранить, прежде чем начнётся следующая. При доступном временном хранилище лимита 256 МБ нет.</small></div></div></form>'
    + '<section id="dtvp-sub-queue-panel" class="dtvp-queue" role="tabpanel" aria-labelledby="dtvp-sub-queue" hidden><p data-empty>Очередь пуста. Выберите серии во вкладке «Скачать».</p><div class="dtvp-queue-heading" data-filled><span data-summary></span></div>' + progressMarkup + '<ul class="dtvp-tasks"></ul><div class="dtvp-task-errors"></div><div class="dtvp-queue-actions" data-filled><button type="button" data-retry>Повторить ошибки</button><button type="button" data-clear>Очистить список</button><button type="button" data-stop>Остановить</button></div></section>'
    + '<p role="status" aria-live="polite"></p><div class="dtvp-actions dtvp-handoff"><a data-save hidden>Скачать файл</a><button type="button" data-next hidden>Продолжить</button></div>';
  const toast = document.createElement('div'); toast.id = 'dubtv-plus-download-progress'; toast.hidden = true;
  toast.innerHTML = '<div class="dtvp-transfer-title">Скачивание серий</div>' + progressMarkup + '<div role="status" aria-live="polite"></div><div class="dtvp-transfer-actions"><a hidden>Скачать файл</a><button type="button" data-next hidden>Продолжить</button><button type="button" data-show>Очередь</button><button type="button" data-close>Закрыть</button></div>';
  const style = document.createElement('style');
  style.textContent = '#dubtv-plus-download-progress{position:fixed;top:16px;right:16px;z-index:10002;width:min(360px,calc(100vw - 32px));box-sizing:border-box;background:var(--color-surface,#141418);color:var(--color-text-primary,#f0f0f0);border:1px solid var(--color-border,#2a2a32);font:13px/1.5 system-ui;box-shadow:0 4px 24px #0006}#dubtv-plus-download-progress a{display:block;color:var(--color-primary-light,#f08a73);}#dubtv-plus-download-progress button{display:block;background:var(--color-surface-hover,#1c1c22);color:inherit;border:0;border-radius:6px;padding:6px 10px;font:inherit;cursor:pointer}#dubtv-plus-download-progress :focus-visible{outline:2px solid #f08a73;outline-offset:2px}';
  style.textContent += `
    #dubtv-plus-download-progress [hidden],#dubtv-plus-download [hidden]{display:none!important}
    #dubtv-plus-download-progress .dtvp-transfer-actions{flex-wrap:wrap}
    #dubtv-plus-download .dtvp-subtabs{display:flex;gap:20px;margin:16px 0;border-bottom:1px solid var(--color-border,#2a2a32)}
    #dubtv-plus-download .dtvp-subtabs [role=tab]{flex:0 0 auto;padding:6px 0;margin-bottom:-1px;background:none;border:0;border-bottom:2px solid transparent;border-radius:0;color:var(--color-text-secondary,#9a9aaa);font-size:14px}
    #dubtv-plus-download .dtvp-subtabs [aria-selected=true]{color:var(--color-text-primary,#f0f0f0);border-bottom-color:var(--color-primary,#d6381c);font-weight:600}
    #dubtv-plus-download [data-badge]{display:inline-block;min-width:18px;margin-left:6px;padding:0 5px;border-radius:99px;background:var(--color-surface-hover,#1c1c22);font-size:11px;font-weight:400;text-align:center}
    #dubtv-plus-download [data-title]{margin:0 0 14px;color:var(--color-text-primary,#f0f0f0);font-weight:600}
    #dubtv-plus-download .dtvp-download-grid{display:grid;grid-template-columns:minmax(150px,max-content) minmax(0,1fr);gap:20px;align-items:start}
    #dubtv-plus-download .dtvp-download-grid .dtvp-field{margin:0}
    #dubtv-plus-download fieldset{border:0;padding:0;margin:0;min-width:0}#dubtv-plus-download legend{display:flex;align-items:center;gap:6px;padding:0;margin-bottom:8px}
    #dubtv-plus-download .dtvp-skip{margin-top:16px}#dubtv-plus-download .dtvp-skip label{margin:8px 0;gap:8px;cursor:pointer}
    #dubtv-plus-download .dtvp-tip{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:22px;height:22px;padding:0;border-radius:50%;font-size:12px;line-height:1}
    #dubtv-plus-download .dtvp-skip,#dubtv-plus-download .dtvp-actions{position:relative}
    #dubtv-plus-download .dtvp-bubble{position:fixed;z-index:2;display:block;width:300px;max-width:calc(100vw - 72px);padding:10px 12px;background:var(--color-surface-hover,#1c1c22);color:var(--color-text-primary,#f0f0f0);border:1px solid var(--color-border,#2a2a32);border-radius:10px;box-shadow:0 8px 24px #0009;font-size:12px;font-weight:400;line-height:1.5;text-align:left}
    #dubtv-plus-download .dtvp-skip .dtvp-bubble{width:340px}#dubtv-plus-download .dtvp-bubble ul{margin:0 0 8px;padding-left:18px;list-style:disc outside}#dubtv-plus-download .dtvp-bubble li{display:list-item}#dubtv-plus-download .dtvp-bubble li::marker{color:var(--color-text-secondary,#9a9aaa)}#dubtv-plus-download .dtvp-bubble li+li{margin-top:6px}#dubtv-plus-download .dtvp-bubble p{margin:6px 0 0;color:var(--color-text-secondary,#9a9aaa)}
    #dubtv-plus-download .dtvp-episode-tools{display:flex;align-items:center;gap:8px;margin-bottom:8px}#dubtv-plus-download .dtvp-episode-tools [data-count]{flex:1;color:var(--color-text-secondary,#9a9aaa);font-size:12px}#dubtv-plus-download .dtvp-episode-tools button{padding:5px 10px;font-size:12px}
    #dubtv-plus-download .dtvp-episode-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(44px,1fr));gap:6px;max-height:182px;overflow-y:auto;overscroll-behavior:contain;padding:8px;background:var(--color-background,#0a0a0c);border:1px solid var(--color-border,#2a2a32);border-radius:8px}
    #dubtv-plus-download .dtvp-episode-list label{position:relative;justify-content:center;margin:0;padding:7px 0;border:1px solid var(--color-border,#2a2a32);border-radius:8px;background:var(--color-surface-hover,#1c1c22);font-size:13px;font-variant-numeric:tabular-nums;cursor:pointer}
    #dubtv-plus-download .dtvp-episode-list input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
    #dubtv-plus-download .dtvp-episode-list .dtvp-on{background:#d6381c33;border-color:var(--color-primary,#d6381c);color:#fff;font-weight:600}
    #dubtv-plus-download .dtvp-episode-list label:has(:focus-visible){outline:2px solid var(--color-primary-light,#f08a73);outline-offset:2px}
    #dubtv-plus-download .dtvp-actions{margin-top:16px}#dubtv-plus-download .dtvp-handoff{margin:0}
    #dubtv-plus-download .dtvp-queue-heading{color:var(--color-text-secondary,#9a9aaa);font-size:12px}
    #dubtv-plus-download .dtvp-tasks{list-style:none;display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 0;padding:6px 6px 0 0;max-height:182px;overflow-y:auto;overscroll-behavior:contain}
    #dubtv-plus-download .dtvp-tasks li{position:relative;min-width:40px;padding:5px 10px;border-radius:99px;background:var(--color-surface-hover,#1c1c22);font-size:13px;font-variant-numeric:tabular-nums;text-align:center;cursor:default}
    #dubtv-plus-download .dtvp-tasks li[data-status=running],#dubtv-plus-download .dtvp-tasks li[data-status=ready]{background:#d6381c1a;color:var(--color-primary-light,#f08a73);box-shadow:inset 0 0 0 1px var(--color-primary,#d6381c)}
    #dubtv-plus-download .dtvp-tasks li[data-status=done]{background:#2e7d3233;color:#8fd19e}#dubtv-plus-download .dtvp-tasks li[data-status=error]{background:#d6381c33}#dubtv-plus-download .dtvp-tasks li[data-status=skipped]{text-decoration:line-through;opacity:.6}
    #dubtv-plus-download .dtvp-tasks li.dtvp-task-title{flex-basis:100%;min-width:0;padding:6px 0 0;background:none;font-weight:600;text-align:left}
    #dubtv-plus-download .dtvp-tasks button{position:absolute;top:-6px;right:-6px;width:18px;height:18px;padding:0;border-radius:50%;background:var(--color-primary,#d6381c);color:#fff;font-size:11px;line-height:18px;opacity:0;pointer-events:none}
    #dubtv-plus-download .dtvp-tasks li:hover button,#dubtv-plus-download .dtvp-tasks li:focus-within button{opacity:1;pointer-events:auto}
    #dubtv-plus-download .dtvp-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
    #dubtv-plus-download .dtvp-task-errors p{margin:10px 0 0;font-size:12px;line-height:1.5}#dubtv-plus-download .dtvp-task-errors button{margin:6px 8px 0 0;padding:4px 10px;font-size:12px}
    #dubtv-plus-download .dtvp-queue-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}#dubtv-plus-download .dtvp-queue-actions button{padding:6px 10px;font-size:12px}
    @media(max-width:480px){#dubtv-plus-download .dtvp-download-grid{grid-template-columns:minmax(0,1fr)}}
    .dtvp-transfer{padding:16px;background:var(--color-background,#0a0a0c);border:1px solid var(--color-border,#2a2a32);border-radius:10px;margin-top:12px}
    .dtvp-transfer[hidden]{display:none!important}.dtvp-transfer-heading,.dtvp-transfer-details,.dtvp-transfer-meter{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0}
    .dtvp-transfer-heading strong{font-size:16px;font-weight:600}.dtvp-transfer-heading [data-queue]{color:var(--color-text-secondary,#9a9aaa);font-size:12px;white-space:nowrap}
    .dtvp-transfer-details{font-size:12px;color:var(--color-text-secondary,#9a9aaa);margin-top:6px}.dtvp-transfer-meter{margin-top:14px}
    .dtvp-transfer progress{appearance:none;display:block;height:6px;min-width:0;width:100%;overflow:hidden;border:0;border-radius:99px;background:var(--color-border,#2a2a32);accent-color:var(--color-primary,#d6381c)}
    .dtvp-transfer progress::-webkit-progress-bar{background:var(--color-border,#2a2a32);border-radius:99px}.dtvp-transfer progress::-webkit-progress-value{background:var(--color-primary,#d6381c);border-radius:99px}.dtvp-transfer progress::-moz-progress-bar{background:var(--color-primary,#d6381c);border-radius:99px}
    .dtvp-transfer [data-percent]{min-width:38px;font-size:12px;text-align:right;font-variant-numeric:tabular-nums}.dtvp-transfer-title{font-weight:600;font-size:14px;margin-bottom:12px}
    #dubtv-plus-download-progress{padding:18px;border-radius:12px;font-family:inherit}#dubtv-plus-download-progress .dtvp-transfer{background:transparent;padding:0;border:0}
    #dubtv-plus-download-progress [role=status]{margin-top:12px;color:var(--color-text-secondary,#9a9aaa);font-size:12px}#dubtv-plus-download-progress [role=status]:empty{display:none}
    #dubtv-plus-download-progress .dtvp-transfer-actions{display:flex;align-items:center;justify-content:flex-end;gap:12px;margin-top:16px}#dubtv-plus-download-progress .dtvp-transfer-actions button,#dubtv-plus-download-progress .dtvp-transfer-actions a{margin:0}
  `;
  document.head.append(style); panel.append(view); document.body.append(toast);
  const host = panel.closest('dialog');
  // The tab counts as open only while it is the selected tab of open settings.
  const visible = () => !panel.hidden && (host?.open ?? true);
  const subtabs = [...view.querySelectorAll('.dtvp-subtabs [role=tab]')];
  function showSub(name) {
    for (const tab of subtabs) {
      const on = tab.id === `dtvp-sub-${name}`;
      tab.setAttribute('aria-selected', String(on)); tab.tabIndex = on ? 0 : -1;
      view.querySelector('#' + tab.getAttribute('aria-controls')).hidden = !on;
    }
  }
  for (const tab of subtabs) tab.onclick = () => showSub(tab.id.slice(9));
  view.querySelector('.dtvp-subtabs').addEventListener('keydown', event => {
    if (!['ArrowLeft','ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const other = subtabs[(subtabs.indexOf(event.target) + 1) % 2]; other.click(); other.focus();
  });
  // A «?» opens one bubble; a tap anywhere else, Esc or leaving the tab closes it.
  let openTip;
  function closeTip() { if (!openTip) return; openTip.hidden = true; view.querySelector(`[aria-controls=${openTip.id}]`).setAttribute('aria-expanded', 'false'); openTip = undefined; }
  for (const button of view.querySelectorAll('.dtvp-tip')) button.onclick = () => {
    const note = view.querySelector('#' + button.getAttribute('aria-controls')), same = openTip === note;
    closeTip(); if (same) return;
    note.hidden = false; button.setAttribute('aria-expanded', 'true'); openTip = note;
    // Fixed to the viewport so it never stretches the settings window; above the «?» when it fits.
    const b = button.getBoundingClientRect(), w = note.offsetWidth, h = note.offsetHeight;
    note.style.left = Math.max(8, Math.min(b.left + b.width / 2 - w / 2, innerWidth - w - 8)) + 'px';
    note.style.top = (b.top - h - 8 >= 8 ? b.top - h - 8 : Math.max(8, Math.min(b.bottom + 8, innerHeight - h - 8))) + 'px';
  };
  document.addEventListener('pointerdown', event => { if (openTip && !openTip.contains(event.target) && !event.target.closest?.('.dtvp-tip')) closeTip(); }, true);
  view.addEventListener('keydown', event => { if (event.key === 'Escape' && openTip) { event.preventDefault(); event.stopPropagation(); closeTip(); } });
  panel.addEventListener('dtvp-show', closeTip);
  // A fixed bubble would drift away from its «?» when the window scrolls or resizes.
  document.addEventListener('scroll', closeTip, true); addEventListener('resize', closeTip);
  const episodeChoice = view.querySelector('.dtvp-episodes');
  const episodeList = episodeChoice.querySelector('.dtvp-episode-list');
  const episodeBoxes = () => [...episodeList.querySelectorAll('[name=episode]')];
  function countEpisodes() {
    const boxes = episodeBoxes();
    for (const box of boxes) box.parentElement.classList.toggle('dtvp-on', box.checked);
    episodeChoice.querySelector('[data-count]').textContent = boxes.length ? `Выбрано: ${boxes.filter(box => box.checked).length} из ${boxes.length}` : '';
    controls();
  }
  episodeList.addEventListener('change', countEpisodes);
  for (const [selector, checked] of [['[data-all]', true], ['[data-none]', false]]) episodeChoice.querySelector(selector).onclick = () => { for (const box of episodeBoxes()) box.checked = checked; countEpisodes(); };
  const qualityChoice = view.querySelector('[name=quality]');
  const skipChoice = view.querySelector('.dtvp-skip');
  // Saved for the player arrow too; kept for this page when storage is blocked.
  let skip = {marks:false, cutOpening:false, cutEnding:false};
  try { const saved = JSON.parse(localStorage.getItem('dubtv-plus-download-skip')); for (const key in skip) if (typeof saved?.[key] === 'boolean') skip[key] = saved[key]; } catch { /* Defaults. */ }
  for (const box of skipChoice.querySelectorAll('input')) {
    box.checked = skip[box.name];
    box.addEventListener('change', () => { skip = {...skip, [box.name]:box.checked}; try { localStorage.setItem('dubtv-plus-download-skip', JSON.stringify(skip)); } catch { /* Session-only choice. */ } });
  }
  const start = view.querySelector('[type=submit]');
  const save = view.querySelector('[data-save]');
  const next = view.querySelector('[data-next]');
  const status = view.querySelector('[role=status]');
  const queueBadge = view.querySelector('[data-badge]');
  const taskList = view.querySelector('.dtvp-tasks');
  const errorList = view.querySelector('.dtvp-task-errors');
  const [retryButton, clearButton, stopButton] = ['retry','clear','stop'].map(name => view.querySelector(`[data-${name}]`));
  const toastStatus = toast.querySelector('[role=status]');
  const toastSave = toast.querySelector('a');
  const toastNext = toast.querySelector('[data-next]');
  const toastClose = toast.querySelector('[data-close]');
  function showProgress(episode, index, total, quality, bytes, percent) {
    for (const box of [view, toast].map(root => root.querySelector('.dtvp-transfer'))) {
      box.hidden = false;
      box.querySelector('[data-episode]').textContent = `Серия ${episode.episodeNumber}`;
      box.querySelector('[data-queue]').textContent = `${index + 1} из ${total}`;
      box.querySelector('[data-quality]').textContent = `${quality ? `${quality}p` : 'Исходное качество'} · MP4`;
      box.querySelector('[data-size]').textContent = `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
      box.querySelector('[data-percent]').textContent = percent === undefined ? '—' : `${percent}%`;
      const bar = box.querySelector('progress');
      if (percent === undefined) bar.removeAttribute('value'); else bar.value = percent;
    }
  }
  function positionToast() {
    const fullscreen = document.fullscreenElement;
    const parent = fullscreen && fullscreen.tagName !== 'VIDEO' ? fullscreen : document.body;
    if (toast.parentElement !== parent) parent.append(toast);
  }
  document.addEventListener('fullscreenchange', positionToast);
  const quick = document.createElement('button'); quick.type = 'button'; quick.id = 'dubtv-plus-download-current';
  quick.setAttribute('aria-label', 'Скачать текущую серию');
  quick.innerHTML = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-5-5 5 5 5-5M5 17v4h14v-4"/></svg>';
  quick.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:36px;height:40px;flex-shrink:0';
  let release, releasePath, loading, attemptedPath, pendingSave, blobUrl, opening = 0, cachedFile, completedFile, browserHandoff=false, recoveryError='';
  // A task is one episode with the quality and OP/ED choice it was added with.
  let tasks = [], current, draining = false, stopped = false, folder, toastDismissed = true, lastStatus = '';
  const recovery = cleanupDownloadCaches().catch(error=>{recoveryError=error.message;});
  const pending = () => tasks.some(task => task.status === 'waiting' || task.status === 'running');
  const episodesText = n => `${n} ${n%10===1&&n%100!==11?'серия':n%10>=2&&n%10<=4&&(n%100<10||n%100>=20)?'серии':'серий'}`;
  function setStatus(text) { lastStatus = status.textContent = toastStatus.textContent = text; }
  function controls() {
    const ready = !!release && releasePath === location.pathname;
    for (const [element, disabled] of [[start,!ready || !!loading || !episodeBoxes().some(box => box.checked)],[quick,!ready],[episodeChoice,!!loading],[qualityChoice,!!loading]]) {
      if (element.disabled !== disabled) element.disabled = disabled;
    }
    const label = draining ? 'В очередь' : 'Скачать'; if (start.textContent !== label) start.textContent = label;
    const closeLabel = pending() ? 'Остановить' : 'Закрыть'; if (toastClose.textContent !== closeLabel) toastClose.textContent = closeLabel;
    const hidden = visible() || toastDismissed;
    if (toast.hidden !== hidden) toast.hidden = hidden;
    if (!hidden) positionToast();
  }
  const STATES = {waiting:'ждёт', running:'качается', ready:'сохраните файл', done:'готово', error:'ошибка', skipped:'пропущена'};
  function button(text, action, label) { const element = document.createElement('button'); element.type = 'button'; element.textContent = text; if (label) element.setAttribute('aria-label', label); element.onclick = action; return element; }
  function render() {
    const count = name => tasks.filter(task => task.status === name).length;
    view.querySelector('[data-empty]').hidden = !!tasks.length;
    for (const element of view.querySelectorAll('[data-filled]')) element.hidden = !tasks.length;
    const active = count('waiting') + count('running') + count('ready');
    queueBadge.hidden = !active; queueBadge.textContent = active;
    if (!tasks.length) for (const root of [view, toast]) root.querySelector('.dtvp-transfer').hidden = true;
    if (current) for (const label of document.querySelectorAll('#dubtv-plus-download [data-queue], #dubtv-plus-download-progress [data-queue]')) label.textContent = `${tasks.indexOf(current.task) + 1} из ${tasks.length}`;
    view.querySelector('[data-summary]').textContent = tasks.length ? `Готово ${count('done')} из ${tasks.length}${count('error') ? ` · ошибок: ${count('error')}` : ''}` : '';
    const titles = new Set(tasks.map(task => task.title)), items = []; let title;
    for (const task of tasks) {
      if (titles.size > 1 && task.title !== title) { const heading = document.createElement('li'); heading.className = 'dtvp-task-title'; heading.textContent = title = task.title; items.push(heading); }
      const item = document.createElement('li'), state = document.createElement('span'), number = task.episode.episodeNumber;
      item.dataset.status = task.status; item.title = `Серия ${number} · ${STATES[task.status]}`;
      state.className = 'dtvp-sr'; state.textContent = ` серия, ${STATES[task.status]}`;
      item.append(String(number), state);
      // Touch has no hover: the first tap focuses the episode and shows ✕, the second cancels it.
      if (['waiting','running','ready'].includes(task.status)) { item.tabIndex = 0; item.onclick = () => item.focus(); item.append(button('✕', () => cancel(task), `Отменить серию ${number}`)); }
      items.push(item);
    }
    taskList.replaceChildren(...items);
    errorList.replaceChildren(...tasks.filter(task => task.status === 'error').map(task => {
      const line = document.createElement('p');
      line.append(`Серия ${task.episode.episodeNumber}: ${task.error}`, document.createElement('br'), button('Повторить', () => retry([task])), button('Пропустить', () => { task.status = 'skipped'; render(); }));
      return line;
    }));
    retryButton.disabled = !count('error');
    clearButton.disabled = !tasks.some(task => ['done','error','skipped'].includes(task.status));
    stopButton.disabled = !draining;
    for (const element of [next, toastNext]) element.textContent = count('waiting') ? 'Продолжить' : 'Готово';
    controls();
  }
  async function clearBlob() {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    browserHandoff=false;
    blobUrl = completedFile = undefined; save.hidden = next.hidden = toastSave.hidden = toastNext.hidden = true;
    save.removeAttribute('href'); toastSave.removeAttribute('href');
    const previous=cachedFile;cachedFile=undefined;await previous?.remove();controls();
  }
  function cleanupWarning(error){setStatus('Не удалось очистить временные данные. Перезагрузите страницу для повторной очистки. '+error.message);}
  // Stops the running episode and drops the waiting ones; finished and failed ones stay listed.
  function stop() {
    stopped = draining;
    tasks = tasks.filter(task => task.status !== 'waiting' && task !== current?.task);
    current?.controller.abort(); pendingSave?.(false); pendingSave = undefined;
    clearBlob().catch(cleanupWarning); render();
  }
  // Cancelling the running episode aborts it like «Остановить» (its partial file is removed), but the queue goes on.
  function cancel(task) {
    if (task === current?.task) { current.controller.abort(); pendingSave?.(false); pendingSave = undefined; }
    else tasks = tasks.filter(t => t !== task);
    render();
  }
  function retry(list) { for (const task of list) Object.assign(task, {status:'waiting', error:''}); stopped = false; toastDismissed = false; render(); drain(); }
  retryButton.onclick = () => retry(tasks.filter(task => task.status === 'error'));
  clearButton.onclick = () => { tasks = tasks.filter(task => !['done','error','skipped'].includes(task.status)); render(); };
  stopButton.onclick = stop;
  const keepExport=()=>!!completedFile&&browserHandoff;
  window.addEventListener('pagehide',()=>{
    // The browser may still be reading a handed-off file; keep it, the rest of the queue ends with the page.
    if(keepExport()){tasks=tasks.filter(task=>task.status!=='waiting');return;}
    const cleanup=current?.clean;stop();cleanup?.().catch(()=>{});
  });
  // The site reloads the whole page when a title opens, which ends the download; meanwhile links open in a new tab.
  document.addEventListener('click', event => {
    if (!draining && !completedFile || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest?.('a[href]');
    if (!link || toast.contains(link) || view.contains(link) || link.hasAttribute('download') || link.target && link.target !== '_self') return;
    const url = new URL(link.href, location.href);
    if (!/^https?:$/.test(url.protocol) || url.href.split('#')[0] === location.href.split('#')[0]) return;
    event.preventDefault(); event.stopImmediatePropagation();
    window.open(url.href, '_blank', 'noopener');
    if (!toast.hidden && !toastStatus.textContent) toastStatus.textContent = 'Пока идёт загрузка, ссылки открываются в новой вкладке.';
  }, true);
  window.addEventListener('beforeunload', event => { if (draining || completedFile) event.preventDefault(); });
  // Closing settings never touches the queue; only «Остановить» does.
  host?.addEventListener('close', () => { closeTip(); if (!draining) toastDismissed = true; controls(); });
  toast.querySelector('[data-show]').onclick = () => { reveal?.(); showSub('queue'); };
  toastClose.onclick = () => {
    if (pending()) stop(); else { pendingSave?.(browserHandoff); pendingSave = undefined; }
    toastDismissed = true; controls();
  };
  async function prepare(force = false) {
    const path = location.pathname;
    if (release && releasePath === path) return release;
    if (loading?.path === path) return loading.promise;
    if (attemptedPath === path && !force) return;
    loading?.controller.abort();
    const request = {path, controller:new AbortController()}; loading = request; attemptedPath = path;
    const timer = setTimeout(() => request.controller.abort(), 10000);
    request.promise = (async () => {
      let data = readDownloadRelease(document, path);
      if (!data) {
        const response = await fetch(path, {credentials:'same-origin', signal:request.controller.signal});
        if (!response.ok) throw new Error(`Не удалось получить серии: ${response.status}.`);
        data = readDownloadRelease(new DOMParser().parseFromString(await response.text(), 'text/html'), path);
      }
      request.controller.signal.throwIfAborted();
      if (!data) throw new Error('Не удалось найти доступные серии в данных страницы. Обновите страницу; возможно, изменился формат сайта.');
      if (location.pathname !== path) return;
      release = data; releasePath = path;
      return data;
    })().finally(() => { clearTimeout(timer); if (loading === request) loading = undefined; controls(); });
    return request.promise;
  }
  // Settings send «dtvp-show» each time this tab appears; the episode list is rebuilt for the current page then.
  panel.addEventListener('dtvp-show', async () => {
    const generation = ++opening, path = location.pathname;
    episodeList.replaceChildren(); countEpisodes();
    view.querySelector('[data-title]').textContent = ''; render();
    if (!path.startsWith('/release/')) { status.textContent = lastStatus; return; }
    status.textContent = 'Загружаю список серий…';
    try {
      const data = await prepare(true);
      if (!visible() || path !== location.pathname || generation !== opening) return;
      if (!data) throw new Error('Не удалось получить список серий.');
      view.querySelector('[data-title]').textContent = data.title;
      const current = currentDownloadEpisode(data) ?? data.episodes[0];
      for (const episode of data.episodes) {
        const label = document.createElement('label'), box = document.createElement('input');
        box.type = 'checkbox'; box.name = 'episode'; box.value = String(episode.episodeNumber); box.checked = episode === current;
        box.setAttribute('aria-label', `Серия ${episode.episodeNumber}`);
        label.append(box, String(episode.episodeNumber)); episodeList.append(label);
      }
      countEpisodes();
      status.textContent = lastStatus;
    } catch (error) { if (visible() && generation === opening) status.textContent = error.name === 'AbortError' ? 'Список серий не загрузился. Попробуйте снова.' : error.message; }
    finally { if (generation === opening) controls(); }
  });
  function browserSave(){
    browserHandoff=true;next.hidden=toastNext.hidden=false;render();
    setStatus(`После сохранения MP4 нажмите «${next.textContent}».`);
  }
  for(const link of [save,toastSave])link.addEventListener('click',event=>{if(!completedFile)event.preventDefault();else browserSave();});
  for (const element of [next, toastNext]) element.onclick = () => { save.hidden = next.hidden = toastSave.hidden = toastNext.hidden = true; pendingSave?.(true); pendingSave = undefined; };
  function enqueue(episodes, quality) {
    if (!release || releasePath !== location.pathname || !episodes.length) return;
    const title = release.title, same = (task, episode) => task.title === title && task.episode.episodeNumber === episode.episodeNumber;
    const added = episodes.filter(episode => !tasks.some(task => same(task, episode) && ['waiting','running','ready'].includes(task.status)));
    toastDismissed = false;
    if (!added.length) { setStatus(episodes.length > 1 ? 'Эти серии уже в очереди.' : 'Эта серия уже в очереди.'); render(); return; }
    // The picker needs the click's user activation, so it opens before any await; one folder serves the whole page.
    if (typeof window.showDirectoryPicker === 'function' && !folder) { folder = window.showDirectoryPicker({mode:'readwrite'}); folder.catch(() => {}); }
    if (!draining) tasks = [];
    tasks = tasks.filter(task => !added.some(episode => same(task, episode)));
    tasks.push(...added.map(episode => ({episode, title, quality, choice:skip, status:'waiting', error:''})));
    stopped = false;
    if (draining) setStatus(`Добавлено в очередь: ${episodesText(added.length)}.`);
    render(); drain();
  }
  async function drain() {
    if (draining) return;
    draining = true; render();
    await recovery;
    let lastError = '', notice = '';
    for (let task; (task = tasks.find(t => t.status === 'waiting'));) {
      const controller = new AbortController(); current = {task, controller};
      task.status = 'running'; render();
      try { await download(task, controller.signal); task.status = 'done'; }
      catch (error) {
        if (controller.signal.aborted) tasks = tasks.filter(t => t !== task);
        // Without a folder every waiting episode would fail the same way.
        else if (error.code === 'folder') { folder = undefined; notice = error.message; tasks = tasks.filter(t => t.status !== 'waiting' && t !== task); }
        else { Object.assign(task, {status:'error', error:error.message}); lastError = `серия ${task.episode.episodeNumber} — ${error.message}`; }
      } finally { current = undefined; await clearBlob().catch(cleanupWarning); }
      render();
    }
    draining = false;
    const done = tasks.filter(t => t.status === 'done').length, errors = tasks.filter(t => t.status === 'error').length;
    setStatus(stopped ? 'Загрузка остановлена.' : errors ? `${done ? `Скачано серий: ${done}. ` : ''}Не удалось скачать: ${lastError || 'см. очередь'}${errors > 1 ? ` (всего ошибок: ${errors})` : ''}` : notice || `Готово. Скачано серий: ${done}.`);
    render();
  }
  async function download(task, signal) {
    const {episode, quality, choice} = task, progress = (...args) => showProgress(episode, tasks.indexOf(task), tasks.length, ...args);
    let writable, createdFile, directory, transmuxer, cache, acquiring=false, storageError='', cleanup;
    const clean = () => acquiring || !cache&&!writable&&!createdFile ? Promise.resolve() : cleanup ??= cache ? cache.remove() : cleanupDownloadFile(writable, directory, createdFile);
    current.clean = clean;
    const baseName = task.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g,'').slice(0,100) || 'DubTV';
    try {
      if (typeof window.showDirectoryPicker === 'function' && folder) {
        try { directory = await folder; }
        catch (error) { signal.throwIfAborted(); throw Object.assign(new Error(error.name === 'AbortError' ? 'Папка не выбрана, серии убраны из очереди.' : error.message), {code:'folder'}); }
      }
      signal.throwIfAborted();
      progress(quality === 'max' ? 0 : Number(quality), 0);
      setStatus('Подготовка видео…');
      const masterUrl = await downloadEpisodeUrl(episode, signal);
      let playlist = parseDownloadPlaylist(await downloadRead(masterUrl, signal, true, 2*1024*1024), masterUrl);
      let actualQuality = quality === 'max' ? 0 : Number(quality);
      if (playlist.variants) {
        // Like the player: the nearest lower quality, else the lowest available.
        const variant = quality === 'max' ? playlist.variants[0] : playlist.variants.find(v => v.height <= Number(quality)) ?? playlist.variants.at(-1);
        actualQuality = variant.height;
        playlist = parseDownloadPlaylist(await downloadRead(variant.url, signal, true, 2*1024*1024), variant.url);
      }
      if (!playlist.segments) throw new Error('Вложенные плейлисты не поддерживаются.');
      progress(actualQuality, 0, 0);
      setStatus('');
      const name = `${baseName} - ${String(episode.episodeNumber).padStart(2,'0')}${actualQuality ? ` - ${actualQuality}p` : ''}.mp4`;
      let file;acquiring=true;
      try{
      if (directory) {
        try { await directory.getFileHandle(name); throw new Error(`Файл «${name}» уже есть в папке.`); }
        catch (error) { if (error.name !== 'NotFoundError') throw error; }
        signal.throwIfAborted(); file = await directory.getFileHandle(name, {create:true}); createdFile = name;
      }
      signal.throwIfAborted(); if (file) writable = await file.createWritable();
      if(!file)cache=await createDownloadCache(reason=>{storageError=reason;});
      }finally{acquiring=false;}
      signal.throwIfAborted();
      const plan = downloadSkipPlan(episode, playlist.durations, choice);
      const chunks = []; let size = 0, init, output = [];
      const collect = data => {
        if (!init) {
          setDownloadDuration(data.initSegment, plan.duration); init = addDownloadChapters(data.initSegment, plan.chapters);
          // Keep track metadata outside temporary storage until the browser file is assembled.
          if (writable) output.push(init); else size += init.length;
        }
        output.push(data.data);
      };
      for (let i = 0; i < playlist.segments.length; i++) {
        if (!plan.keep[i]) { transmuxer?.dispose(); transmuxer = undefined; continue; }
        // mux.js ignores a new base time mid-stream, so each run of kept segments gets its own transmuxer; the first init segment stays.
        if (!transmuxer) { transmuxer = new muxmp4.Transmuxer({remux:true, baseMediaDecodeTime:Math.round(plan.starts[i]*90000)}); transmuxer.on('data', collect); }
        const bytes = await downloadRead(playlist.segments[i], signal);
        signal.throwIfAborted(); output = []; transmuxer.push(bytes); transmuxer.flush();
        for (const part of output) {
          size += part.length;
          if (!writable && !cache && size > 256*1024*1024) throw new Error(`Временное хранилище недоступно, а серия больше 256 МБ. Выберите меньшее качество. ${storageError}`);
          if (writable) await writable.write(part); else if(cache)await cache.write(part);else chunks.push(part);
        }
        progress(actualQuality, size, Math.round((i+1)/playlist.segments.length*100));
      }
      transmuxer?.dispose(); transmuxer = undefined;
      signal.throwIfAborted(); if (!init || size <= init.length) throw new Error('Не удалось собрать MP4 из видео и звука.');
      setStatus('Сохранение MP4…');
      if (writable) { await writable.close(); writable = undefined; createdFile = undefined; return; }
      const completed=cache?await cache.finish():new Blob(chunks,{type:'video/mp4'});chunks.length=0;
      signal.throwIfAborted();
      if(completed.size+init.length!==size)throw Error(`Временный файл записался не полностью (${cache?.kind??'память'}: ожидалось ${size-init.length} байт, записано ${completed.size}). Повторите загрузку.`);
      completedFile=new File([init,completed],name,{type:'application/octet-stream'});
      const header=new Uint8Array(await completedFile.slice(0,init.length).arrayBuffer());
      if(completedFile.size!==size||header.length!==init.length||!header.every((byte,index)=>byte===init[index]))throw Error('Не удалось сохранить заголовок MP4. Повторите загрузку.');
      signal.throwIfAborted();
      blobUrl=URL.createObjectURL(completedFile);cachedFile=cache;cache=undefined;
      for(const link of [save,toastSave]){link.href=blobUrl;link.download=completedFile.name;link.hidden=false;}
      task.status='ready';render();
      setStatus('MP4 готов. Нажмите «Скачать файл».'+(recoveryError?' Не удалось очистить прежние временные данные: '+recoveryError:''));
      // Safari needs a tap per file, and the next episode would need the same storage, so the queue waits here.
      const saved = await new Promise(resolve => { pendingSave = resolve; });
      signal.throwIfAborted();
      if (!saved) throw new Error('Файл не сохранён.');
    } catch (error) {
      let cleanupFailed = false;
      try { await clean(); } catch { cleanupFailed = true; }
      throw cleanupFailed && !signal.aborted ? new Error(`${error.message} Браузер не разрешил удалить пустой файл — удалите его из папки вручную.`) : error;
    } finally { transmuxer?.dispose(); }
  }
  view.querySelector('form').addEventListener('submit', event => {
    event.preventDefault();
    if (!release) return;
    const chosen = new Set(episodeBoxes().filter(box => box.checked).map(box => box.value));
    enqueue(release.episodes.filter(e => chosen.has(String(e.episodeNumber))), qualityChoice.value);
  });
  quick.addEventListener('click', () => {
    if (!release) return;
    const episode = currentDownloadEpisode(release);
    if (!episode) { toastDismissed = false; setStatus('Не удалось определить текущую серию. Откройте выбор серий в настройках.'); controls(); return; }
    const badge = document.querySelector('main video, #main video')?.parentElement.querySelector('button[aria-label^="Качество: "]');
    const quality = badge?.textContent.trim().match(/^(\d+)p$/)?.[1] ?? 'max';
    enqueue([episode], quality);
  });
  return () => {
    const path = location.pathname;
    // The queue keeps its own copy of each episode, so it outlives the page it was filled on.
    if ((releasePath && releasePath !== path) || (loading && loading.path !== path)) {
      loading?.controller.abort(); release = undefined; releasePath = undefined;
      if (visible()) panel.dispatchEvent(new Event('dtvp-show'));
    }
    const away = !path.startsWith('/release/');
    view.querySelector('[data-away]').hidden = !away; view.querySelector('[data-picker]').hidden = away;
    const video = document.querySelector('main video, #main video');
    const badge = !away && video?.parentElement.querySelector('button[aria-label^="Качество: "]');
    if (badge) { quick.className = badge.className; if (quick.previousElementSibling !== badge) badge.after(quick); }
    else quick.remove();
    controls();
    if (!away && attemptedPath !== path) prepare().catch(error => { quick.title = error.message; });
    if (release && releasePath === path) quick.title = 'Добавить текущую серию в очередь загрузки';
  };
}
