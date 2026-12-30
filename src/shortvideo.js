/* ================= 分支功能：短文成片（今日头条 / 小红书竖屏短视频） =================
 * 流程（v2.80 完整对标睡前故事）：贴短文 → ① LLM 自动拆镜（每镜旁白 + 精简短字幕 + 出场角色）
 *       → ② 角色定妆照（chars[].refURL，全书人物一致性锚点，强制门禁）
 *       → ③ 每镜首帧插画（把出场角色的定妆照作为参考图传给图像模型）
 *       → ④ 逐句 TTS 配音（真实句长）+ 字幕三档按真实时长对齐（音字同步）
 *       → ⑤ Agnes 动态视频（有插画走 keyframe 首帧，无则退文生视频）
 *       → ⑥ 浏览器内成片预览 + MediaRecorder 导出 MP4（字幕烧录进画面）。
 * 复用现有 AI 抽象：apiPost / apiPostAgnes / apiPostTts / buildTtsBody / decodeAudioBuf /
 *       concatAudioBufs / resampleBuf / abToB64 / submitAgnesVideo / parseShotArray /
 *       lsSet / audSave / audUrl / cameraLangEn。
 * 无 key 演示模式：SVG 占位画面 + 浏览器朗读，便于离线验证全链路交互。
 * 数据按 pid 命名空间隔离（与睡前故事 / 分镜一致）：LS+pid+':svlist' 索引、LS+pid+':svwork_'+id 正文。
 */
function initShortVideoState(){
  if(!state.shortvid) state.shortvid = newSvWorkObj('');
}
function newSvWorkObj(text){
  return {
    id:'sv_' + Date.now().toString(36) + '_' + Math.floor(Math.random() * 1e6).toString(36),
    title:'', text:text || '', adapted:'', adaptSig:'', subMode:'', ratio:'9:16', style:'自然讲述', voice:'',
    artStyle:'写实电影感', chars:[ newSvChar('主角') ],   /* v2.80：角色定妆照（人物一致性锚点） */
    shotsN:0, seconds:0,
    shots:[], sig:'', status:'idle', demo:false,
    _cur:0, _playing:false, _moviePlaying:false, videoStatus:'',
    _genVidRunning:false, _genAudRunning:false, _splitting:false, _exporting:false,
    _charRefRunning:false, _genImgRunning:false
  };
}
function newSvShot(){
  return {
    no:0, scene:'', prompt:'', camera:'', narration:'', brief:'', seconds:6,
    cast:[], imgURL:'', imgErr:'',   /* v2.80：出场角色 + 首帧插画 */
    vidURL:'', vidErr:'', taskId:'', vstat:'未生成',
    audURL:'', audRemote:false, audErr:'', audDur:0,
    cues:[], _vrun:false, _arun:false, _irun:false
  };
}
/* -------- v2.80：角色与定妆照（完整对标睡前故事 bedChars / bedRequireCharRef） --------
 * 定妆照 chars[].refURL 是人物一致性的锚：每镜插画把「出场角色」的定妆照作为参考图
 * （extra_body.image），视频首帧再用插画（keyframe）——跳过它，人物会逐镜漂移。
 * 因此插画与视频入口统一过一道门禁，不依赖按钮 disabled（控制台 / 旧数据 / 其它入口都可能绕过 UI）。 */
function newSvChar(name){
  return { id:'c_' + Date.now().toString(36) + '_' + Math.floor(Math.random()*1e6).toString(36),
           name:name || '主角', desc:'', refURL:'', refErr:'' };
}
function svChars(w){
  w = w || state.shortvid || {};
  var arr = Array.isArray(w.chars) ? w.chars.filter(function(c){ return c && typeof c === 'object'; }) : [];
  if(!arr.length) arr = [ newSvChar('主角') ];
  arr = arr.slice(0, 4);
  w.chars = arr;   /* 写回：空数组时后续改元素属性才落到作品对象上；顺带截断到 4 个 */
  return arr;
}
function svCharName(c, i){ var n = c && String(c.name || '').trim(); return n || ('主角' + ((num(i)||0)+1)); }
function svCastList(raw){
  if(!Array.isArray(raw)) return [];
  var out = [];
  for(var i=0;i<raw.length;i++){ var v = String(raw[i] == null ? '' : raw[i]).trim(); if(v && out.indexOf(v) < 0) out.push(v); }
  return out.slice(0, 4);
}
function svAutoNamed(nm){ return !nm || /^主角[0-9]*$/.test(nm); }
/* 由每镜 cast（角色名数组）解析出出场角色在 chars 里的索引；优先精确同名，其次包含匹配 */
function svCastIndexes(w, names){
  w = w || state.shortvid || {};
  var cs = svChars(w), out = [], list = svCastList(names);
  for(var k=0;k<list.length;k++){
    var n = list[k], hit = -1;
    for(var i=0;i<cs.length;i++){ var cn = svCharName(cs[i], i); if(!svAutoNamed(cn) && cn === n){ hit = i; break; } }
    if(hit < 0){
      for(var j=0;j<cs.length;j++){ var cj = svCharName(cs[j], j); if(svAutoNamed(cj)) continue;
        if(n.indexOf(cj) >= 0 || cj.indexOf(n) >= 0){ hit = j; break; } }
    }
    if(hit >= 0 && out.indexOf(hit) < 0) out.push(hit);
  }
  if(!out.length) out.push(0);   /* 探不到＝只有主角，绝不把全部角色塞进单镜画面 */
  return out;
}
function svCharRefs(w, only){
  w = w || state.shortvid || {};
  var cs = svChars(w), out = [];
  var use = (Array.isArray(only) && only.length) ? only : cs.map(function(_, i){ return i; });
  for(var k=0;k<use.length;k++){ var c = cs[use[k]]; if(c && c.refURL && String(c.refURL).trim()) out.push(String(c.refURL).trim()); }
  return out;
}
function svCharDesc(w){
  w = w || state.shortvid || {};
  var cs = svChars(w), parts = [];
  for(var i=0;i<cs.length;i++){
    var d = String(cs[i].desc || '').trim();
    if(d) parts.push(cs.length > 1 ? (svCharName(cs[i], i) + '：' + d) : d);
  }
  return parts.join('；');
}
function svCharRefReady(){
  var w = state.shortvid;
  var cs = w ? svChars(w) : [];
  for(var i=0;i<cs.length;i++){ if(cs[i].refURL && String(cs[i].refURL).trim()) return true; }
  return false;
}
/* 强制门禁：没定妆照就拦截并高亮 ② 区，给因果说明；不自动替用户消耗额度 */
function svRequireCharRef(){
  if(svCharRefReady()) return true;
  var w = state.shortvid;
  var msg = (w && w._charRefRunning)
    ? '角色定妆照正在生成，请稍候…完成后即可生成插画与短视频'
    : '请先完成「② 生成角色定妆照」——它锁定每镜出场角色的形象，是生成插画与短视频的前置条件';
  toast(msg);
  try{
    var gate = $('sv-gate');
    if(gate && gate.classList){
      gate.classList.remove('sv-gate-flash'); void gate.offsetWidth; gate.classList.add('sv-gate-flash');
      if(gate.scrollIntoView) gate.scrollIntoView({ block:'nearest' });
    }
  }catch(e){}
  return false;
}
/* 演示模式 SVG 占位图（无 Agnes Key 时也能走通定妆照 / 插画全链路） */
function svDemoSvg(label){
  var t = String(label || '角色').replace(/[<>&]/g, '').slice(0, 14);
  var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="1280">'
    + '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#26324a"/>'
    + '<stop offset="1" stop-color="#5c6f8f"/></linearGradient></defs>'
    + '<rect width="720" height="1280" fill="url(#g)"/>'
    + '<text x="360" y="640" fill="#e8eef8" font-size="46" text-anchor="middle" font-family="sans-serif">'
    + t + '</text></svg>';
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}
/* -------- 命名与存储（按 pid 隔离） -------- */
var svReady = false;
function svNs(){ return state.pid || 'g'; }
function svListLoad(){
  try{ var raw = localStorage.getItem(LS + svNs() + ':svlist'); if(!raw) return []; var o = JSON.parse(raw); return Array.isArray(o) ? o : []; }catch(e){ return []; }
}
function svListSave(list){ lsSet(LS + svNs() + ':svlist', JSON.stringify(list || []), { warn:true, msg:'短文成片作品索引保存失败（存储已满）' }); }
function svWorkKey(id){ return LS + svNs() + ':svwork_' + id; }
function svAudKey(i){ return ((state.shortvid && state.shortvid.id) ? state.shortvid.id : 'sv') + '_sv_' + i; }
function safeParseSv(raw){ try{ var o = JSON.parse(raw); return (o && typeof o === 'object') ? o : null; }catch(e){ return null; } }
/* 文本签名：正文一变就要重新拆镜 */
function svSigOf(t){
  t = String(t || '');
  var h = 5381;
  for(var i = 0; i < t.length; i++){ h = ((h * 33) ^ t.charCodeAt(i)) >>> 0; }
  return t.length + ':' + h.toString(36);
}
function svStorySig(){ return svSigOf(state.shortvid && state.shortvid.text); }
/* v2.82：改编稿有效 = 有改编稿 且 其签名与当前原文一致（原文一改就失效，防文案错配）。
 * 用户手改改编稿不改变 adaptSig——所以「AI 结果上手改」仍有效。 */
function svAdaptOk(w){
  w = w || state.shortvid || {};
  var a = String(w.adapted || '').trim();
  return !!(a && w.adaptSig && w.adaptSig === svSigOf(w.text));
}
/* 拆镜该用哪份文本：改编稿有效时用改编稿，否则用原文（老作品无改编稿→行为不变） */
function svInputText(w){
  w = w || state.shortvid || {};
  return svAdaptOk(w) ? String(w.adapted) : String(w.text || '');
}
function ensureShortVideo(){
  var list = svListLoad();
  if(!list.length){
    var ns = newSvWorkObj('');
    state.shortvid = ns; state.shortvidId = ns.id;
    state.shortvidList = [ { id:ns.id, title:'', updated:Date.now() } ];
    svListSave(state.shortvidList);
    populateSvInputs(ns);
    svReady = true; return;
  }
  state.shortvidList = list;
  var cur = state.shortvidId;
  if(!cur || !list.some(function(x){ return x.id === cur; })) cur = list[0].id;
  state.shortvidId = cur;
  loadSvWork(cur, true);
}
function loadSvWork(id, initial){
  var raw = null; try{ raw = localStorage.getItem(svWorkKey(id)); }catch(e){}
  var o = raw ? safeParseSv(raw) : null;
  if(!o) o = newSvWorkObj('');
  o.id = id;
  o.shots = Array.isArray(o.shots) ? o.shots.map(function(s){
    var d = newSvShot();
    return {
      no:num(s.no) || d.no, scene:String(s.scene || ''), prompt:String(s.prompt || ''),
      camera:String(s.camera || ''), narration:String(s.narration || ''), brief:String(s.brief || ''),
      seconds:svClampSec(num(s.seconds) || d.seconds),
      cast:svCastList(s.cast), imgURL:String(s.imgURL || ''), imgErr:String(s.imgErr || ''),
      vidURL:String(s.vidURL || ''), vidErr:String(s.vidErr || ''), taskId:String(s.taskId || ''),
      vstat:s.vstat || '未生成',
      audRemote:!!s.audRemote, audErr:String(s.audErr || ''), audDur:num(s.audDur) || 0,
      audURL:(s.audRemote && s.audURL && String(s.audURL).indexOf('blob:') !== 0) ? s.audURL : '',
      cues:Array.isArray(s.cues) ? s.cues.map(function(c){ return { t0:num(c.t0) || 0, t1:num(c.t1) || 0, text:String(c.text || '') }; }) : []
    };
  }) : [];
  /* 本机音频按 id+'_sv_'+i 重新链接 blob URL */
  o.shots.forEach(function(s, i){ if(!s.audRemote){ try{ var u = audUrl(id + '_sv_' + i); if(u) s.audURL = u; }catch(e){} } });
  o.artStyle = String(o.artStyle || '写实电影感');
  o.adapted = String(o.adapted || ''); o.adaptSig = String(o.adaptSig || '');
  o._adapting = false;
  o.chars = Array.isArray(o.chars) ? o.chars.slice(0, 4).map(function(c, i){
    return { id:(c && c.id) || ('c_' + i), name:(c && c.name) || ('主角' + (i + 1)),
             desc:(c && c.desc) || '', refURL:(c && c.refURL) || '', refErr:'' };
  }) : [ newSvChar('主角') ];
  if(!o.chars.length) o.chars = [ newSvChar('主角') ];
  o._cur = 0; o._playing = false; o._moviePlaying = false; o.demo = false;
  o.videoStatus = ''; o._genVidRunning = false; o._genAudRunning = false; o._splitting = false; o._exporting = false;
  o._charRefRunning = false; o._genImgRunning = false; o._adapting = false;
  state.shortvid = o;
  if(!initial) populateSvInputs(o);
  svReady = true;
  resumeSvPolls();
}
function saveSvWork(w){
  if(!w || !w.id) return;
  var hasData = String(w.text || '').trim() || w.shots.length || w.title;
  if(!hasData){ var ex = null; try{ ex = localStorage.getItem(svWorkKey(w.id)); }catch(e){} if(ex) return; }
  var payload = {
    id:w.id, title:w.title || '', text:w.text || '', adapted:w.adapted || '', adaptSig:w.adaptSig || '',
    subMode:w.subMode || '', ratio:w.ratio || '9:16',
    style:w.style || '自然讲述', voice:w.voice || '', shotsN:svShotNOf(w),
    seconds:svSecOf(w), sig:w.sig || '', status:w.status || '',
    artStyle:w.artStyle || '写实电影感',
    chars:svChars(w).map(function(c){
      return { id:c.id, name:c.name || '主角', desc:c.desc || '', refURL:c.refURL || '' };
    }),
    shots:(w.shots || []).map(function(s){
      var o = {
        no:s.no, scene:s.scene || '', prompt:s.prompt || '', camera:s.camera || '',
        narration:s.narration || '', brief:s.brief || '', seconds:svClampSec(num(s.seconds) || 6),
        cast:svCastList(s.cast), imgURL:String(s.imgURL || ''), imgErr:String(s.imgErr || ''),
        vidURL:s.vidURL || '', vidErr:s.vidErr || '', taskId:s.taskId || '', vstat:s.vstat || '未生成',
        audRemote:!!s.audRemote, audErr:s.audErr || '', audDur:num(s.audDur) || 0,
        cues:(s.cues || []).map(function(c){ return { t0:num(c.t0) || 0, t1:num(c.t1) || 0, text:String(c.text || '') }; })
      };
      if(s.audRemote && s.audURL && s.audURL.indexOf('blob:') !== 0) o.audURL = s.audURL;
      return o;
    })
  };
  lsSet(svWorkKey(w.id), JSON.stringify(payload), { warn:true, msg:'短文成片本机保存失败（存储已满），请导出备份' });
  var list = state.shortvidList || [], found = false;
  list.forEach(function(x){ if(x.id === w.id){ x.title = w.title || ''; x.updated = Date.now(); found = true; } });
  if(!found) list.push({ id:w.id, title:w.title || '', updated:Date.now() });
  state.shortvidList = list; svListSave(list);
}
function saveShortVideo(){ if(!svReady) return; if(!state.shortvid || !state.shortvid.id) return; saveSvWork(state.shortvid); }
/* v2.76 自动模式：镜头数/每镜秒数为 0 时交给 AI 决定。
 * 上限取视频模型硬能力：agnes-video-2.5-flash 支持 4-12s，故 5-12；设置里可调，默认 12。 */
function svMaxSecOf(){ return Math.max(5, Math.min(12, num(cfg.svMaxSec) || 12)); }
function svShotNOf(w){ var v = num(w && w.shotsN); return v > 0 ? Math.max(2, Math.min(24, Math.round(v))) : 0; }
function svSecOf(w){ var v = num(w && w.seconds); return v > 0 ? svClampSec(v) : 0; }
/* 自动镜头数：中文朗读约 4.5 字/秒，每镜约 45 字 → 约 10 秒；再 clamp 到 2-24 */
function svAutoN(text){
  var t = String(text || '').replace(/\s+/g, ''); if(!t) return 6;
  return Math.max(2, Math.min(24, Math.ceil(Array.from(t).length / 45)));
}
/* 自动每镜秒数：按该镜平均分到的字数估算，clamp 到 5-上限 */
function svAutoSec(text, n, maxSec){
  var t = String(text || '').replace(/\s+/g, '');
  var per = Math.ceil(Array.from(t).length / Math.max(1, num(n) || 1));
  var sec = Math.round(per / 4.5);
  return Math.max(5, Math.min(maxSec || svMaxSecOf(), sec || 6));
}
function svClampSec(s){ return Math.min(svMaxSecOf(), Math.max(5, Math.round(num(s) || 6))); }
function populateSvInputs(w){
  w = w || state.shortvid || {};
  if($('sv-text')) $('sv-text').value = w.text || '';
  if($('sv-adapted')) $('sv-adapted').value = w.adapted || '';
  if($('sv-style')) $('sv-style').value = w.style || '自然讲述';
  if($('sv-ratio')) $('sv-ratio').value = w.ratio || '9:16';
  if($('sv-submode')) $('sv-submode').value = svCurSubMode();
  if($('sv-artstyle')) $('sv-artstyle').value = w.artStyle || '写实电影感';
  if($('sv-n')) $('sv-n').value = String(svShotNOf(w));
  if($('sv-sec')) $('sv-sec').value = String(svSecOf(w));
}
function syncSvOpts(){
  var w = state.shortvid;
  if($('sv-text')) w.text = $('sv-text').value.trim();
  if($('sv-adapted')) w.adapted = $('sv-adapted').value.trim();
  if($('sv-style')) w.style = $('sv-style').value;
  if($('sv-ratio')) w.ratio = $('sv-ratio').value;
  if($('sv-submode')) w.subMode = $('sv-submode').value;
  if($('sv-artstyle')) w.artStyle = $('sv-artstyle').value;
  if($('sv-n')) w.shotsN = svShotNOf({ shotsN:$('sv-n').value });
  if($('sv-sec')) w.seconds = svSecOf({ seconds:$('sv-sec').value });
}
/* 字幕档：作品内可覆盖，缺省走设置抽屉的全局默认 */
function svCurSubMode(){
  var w = state.shortvid || {};
  var m = w.subMode || cfg.svSubMode || 'full';
  return (m === 'full' || m === 'brief' || m === 'none') ? m : 'full';
}
function syncSvWorkSelect(){
  var sel = $('sv-work-select'); if(!sel) return;
  var list = state.shortvidList || [], cur = state.shortvidId || '';
  sel.innerHTML = '';
  if(!list.length){ var o0 = document.createElement('option'); o0.value=''; o0.textContent='（暂无，点＋新建）'; sel.appendChild(o0); return; }
  list.forEach(function(x){
    var o = document.createElement('option'); o.value = x.id;
    var full = String(x.title || (x.id || '未命名作品')).trim() || '未命名作品';
    var chars = Array.from(full), MAX = 30;
    o.textContent = chars.length > MAX ? chars.slice(0, MAX).join('') + '…' : full;
    if(chars.length > MAX) o.title = full;
    sel.appendChild(o);
  });
  sel.value = cur;
}
function selectSvWork(id){
  if(!id) return;
  saveShortVideo();
  state.shortvidId = id;
  loadSvWork(id);
  svStop();
  var stage = $('sv-stage'); if(stage){ stage.style.display='none'; stage.classList.remove('sv-full'); }
  renderShortVideo();
  toast('已切换到：' + (state.shortvid.title || '未命名作品'));
}
function newSvWork(){
  saveShortVideo();
  var ns = newSvWorkObj('');
  state.shortvid = ns; state.shortvidId = ns.id;
  state.shortvidList = state.shortvidList || [];
  state.shortvidList.push({ id:ns.id, title:'', updated:Date.now() });
  svListSave(state.shortvidList);
  populateSvInputs(ns);
  var stage = $('sv-stage'); if(stage){ stage.style.display='none'; stage.classList.remove('sv-full'); }
  renderShortVideo();
  if($('sv-text')) $('sv-text').focus();
  toast('已新建空白作品，粘贴短文后点「① 自动拆镜」');
}
function delSvWork(){
  var id = state.shortvidId; if(!id) return;
  var label = state.shortvid.title || '未命名作品';
  if(!confirm('确定删除作品「' + label + '」？字幕 / 配音 / 视频都将一并删除，且不可恢复。')) return;
  try{ localStorage.removeItem(svWorkKey(id)); }catch(e){}
  (state.shortvid.shots || []).forEach(function(s, i){ try{ localStorage.removeItem(audKey(svAudKey(i))); }catch(e){} });
  var list = (state.shortvidList || []).filter(function(x){ return x.id !== id; });
  state.shortvidList = list; svListSave(list);
  if(!list.length){ var ns = newSvWorkObj(''); state.shortvid = ns; state.shortvidId = ns.id; state.shortvidList = [{ id:ns.id, title:'', updated:Date.now() }]; svListSave(state.shortvidList); }
  else { state.shortvidId = list[0].id; loadSvWork(list[0].id); }
  populateSvInputs(state.shortvid);
  renderShortVideo();
  toast('已删除作品「' + label + '」');
}

/* -------- 演示资源：SVG 占位画面（无 Agnes Key 时验证链路） -------- */
function svDemoImage(i, shot){
  var colors = ['#2b2d6e','#3a2b6e','#1f4d6e','#6e2b4d','#2b6e4d','#6e5a2b'];
  var bg = colors[i % colors.length];
  var t = String(shot.scene || shot.narration || '').slice(0, 32);
  var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="1280">'
    + '<rect width="720" height="1280" fill="' + bg + '"/>'
    + '<circle cx="560" cy="150" r="70" fill="#ffe9a8" opacity="0.85"/>'
    + '<text x="360" y="600" fill="#ffffff" font-size="34" text-anchor="middle" font-family="sans-serif">第 ' + (i + 1) + ' 镜</text>'
    + '<text x="360" y="670" fill="#ffe9a8" font-size="22" text-anchor="middle" font-family="sans-serif">' + t + '</text>'
    + '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/* -------- ① 自动拆镜 -------- */
/* -------- v2.82：拆镜前的「AI 理解与改编」——把原文改写成适合竖屏短视频的口播稿 --------
 * 可选步骤：用户不改编也能直接拆镜（走原文）；改编稿单独存 w.adapted，原文一改即失效。 */
function svAdaptSys(){
  return '你是资深短视频编导，擅长把一篇普通短文改写成适合今日头条 / 小红书竖屏短视频的口播稿。'
    + '请先在心里读懂原文的主题、信息与情绪，再改写，要求：'
    + '【口语化】把书面语、长句、复杂从句改成能朗读出来的短句，读起来自然顺口；'
    + '【钩子】先按下面的判别规则判断题材，再从三种钩子里选最贴合的一种（只选一种，不要堆叠）：'
    + '判别规则·悬念式：原文含悬疑/神秘/失踪/秘密/真相/揭秘/离奇/意外/反转等，或情节留白、吊人胃口；'
    + '判别规则·反问式：原文含为什么/难道/是否/该不该/有没有等疑问词，或属观点/知识/情感共鸣类且无明显情节冲突；'
    + '判别规则·冲突式：原文含冲突/矛盾/对立/争吵/失败/困境/不甘/反抗/但是/然而等，或有人物对抗、两难抉择、强烈反差；'
    + '悬念式写法：开头埋下悬念、留白吊胃口；'
    + '反问式写法：开头抛出一个直击痛点的问题；'
    + '冲突式写法：开头直接亮出对立或反差，可参考多种写法——「一边是…一边是…」两难式、「所有人都劝他…可他偏要…」反抗式、「平静表面下暗流涌动，直到…」爆发式、「一个要…一个死死拦着…」对峙式，也可自拟其他写法；'
    + '钩子必须贴合本篇具体内容，不要套用通用模板，能在 3 秒内抓住观众；'
    + '【节奏】按「场景—冲突—结果—观点」推进，句子短、有停顿感，适合配字幕；'
    + '【画面感】多写能拍出画面的具体描写，少写抽象议论；'
    + '【忠于原文】不编造原文没有的事实、数据或人物，不夸大；保持原意与信息完整；'
    + '【纯文本】只输出改写后的口播稿正文，不要标题、不要解释、不要 Markdown、不要代码块。';
}
/* v2.83：按题材选钩子——先判断题材，再从悬念/反问/冲突中选最贴合的一种 */
function svHookKind(text){
  var s = String(text || '');
  if(/悬疑|神秘|失踪|秘密|真相|揭秘|没想到|想不到|竟然|居然|谜|离奇|诡异|未解|背后|突然|第一次|震惊/.test(s)) return 'suspense';
  if(/冲突|矛盾|争吵|争执|对立|失败|挫折|逆袭|反抗|斗争|危机|竞争|不甘|被迫|困境|对抗|决战|但是|然而|却不/.test(s)) return 'conflict';
  if(/为什么|难道|是否|真的吗|凭什么|如何|怎样|该不该|值得吗|有没有|想过|其实|所谓|究竟/.test(s)) return 'question';
  return 'question'; /* 无明显题材时反问式最通用 */
}
/* v2.84：冲突式开头多种写法，按文本签名确定性选取——同一原文每次改编结果一致 */
var svConflictHooks = [
  '一边是退无可退的困境，一边是绝不回头的执念，故事从这里开始。',
  '所有人都劝他放弃，可他偏要在这条路上走到黑——对峙，才刚刚开始。',
  '平静的表面下早已暗流涌动，直到那一刻，藏着的矛盾彻底摊开了。',
  '一个要往前冲，一个死死拦在面前，谁也不肯让步的局面，就这么来了。'
];
function svDemoHook(kind, seed){
  if(kind === 'suspense') return '有件事一直没人敢说，直到今天，真相终于藏不住了。';
  if(kind === 'conflict'){
    var sig = svSigOf(seed || '').split(':')[1];
    var n = parseInt(sig, 36) || 0;
    return svConflictHooks[n % svConflictHooks.length];
  }
  return '你有没有想过，那些最平常的日子，其实藏着最容易忽略的答案？';
}
/* 演示模式（无文本 Key）：规则化改编——拆短句、按题材选钩子与收尾，保证离线可验证全链路 */
function svDemoAdapt(text){
  var src = String(text || '').replace(/\s+/g, ' ').trim();
  if(!src) return '';
  var segs = src.split(/(?<=[。！？；\n!?;])/).map(function(x){ return x.trim(); }).filter(Boolean);
  var body = segs.map(function(x){ return x.replace(/[；;]$/, '。'); }).join('\n');
  return svDemoHook(svHookKind(src), src) + '\n' + body + '\n看到最后，你会明白这背后真正的原因。';
}
/* 生成改编稿：有 Key 调 LLM，无 Key 走演示规则。结果写入 w.adapted 并可编辑。 */
function svAdaptContent(){
  syncSvOpts();
  var w = state.shortvid, myId = w.id;
  if(!String(w.text || '').trim()){ toast('请先粘贴短文'); return Promise.resolve(false); }
  if(w._adapting){ toast('正在改编，请稍候…'); return Promise.resolve(false); }
  var sig = svSigOf(w.text);
  w._adapting = true;
  w.status = '正在理解短文并改写为口播稿…'; renderShortVideo();
  /* 无文本 Key：演示改编 */
  if(!cfg.textBase || !cfg.textKey){
    w.adapted = svDemoAdapt(w.text); w.adaptSig = sig; w._adapting = false;
    w.status = '已生成演示口播稿（' + Array.from(w.adapted).length + ' 字，可在下方修改）— 下一步点 ① 自动拆镜';
    saveSvWork(w); renderShortVideo(); toast('未配置文本模型 Key，使用演示改编');
    return Promise.resolve(true);
  }
  return apiPost(cfg.textBase.replace(/\/+$/, '') + '/chat/completions', cfg.textKey, {
    model:cfg.textModel, temperature:0.7, max_tokens:3000,
    messages:[{ role:'system', content:svAdaptSys() }, { role:'user', content:String(w.text).slice(0, 20000) }]
  }).then(function(r){
    /* v2.85：apiPost 返回 {status,text,headers}，须先 parseJsonSafe(r.text)，不能直接读 r.choices */
    var j = parseJsonSafe(r && r.text);
    var content = j && j.choices && j.choices[0] && (j.choices[0].message && j.choices[0].message.content || j.choices[0].text);
    if(r && r.status >= 400 || !content) throw new Error('改编结果为空（HTTP ' + ((r && r.status) || '?') + '）');
    var text = String(content).replace(/^```[a-zA-Z]*\n?/, '').replace(/```$/, '').trim();
    if(text.length < 20) throw new Error('改编结果过短');
    if(state.shortvidId !== myId){ w._adapting = false; return false; }
    w.adapted = text; w.adaptSig = sig; w._adapting = false;
    w.status = '口播稿已改编（' + Array.from(text).length + ' 字，可在下方修改）— 下一步点 ① 自动拆镜';
    saveSvWork(w); renderShortVideo(); toast('口播稿改编完成，可直接拆镜');
    return true;
  }).catch(function(e){
    console.error(e);
    if(state.shortvidId === myId){
      w._adapting = false; w.adapted = ''; w.adaptSig = '';
      w.status = '改编失败：' + guessCorsMsg(e);
      renderShortVideo(); toast('改编失败：' + guessCorsMsg(e));
    }
    return false;
  });
}
function svSplitSys(n, sec, maxSec){
  maxSec = maxSec || svMaxSecOf();
  var countRule = n
    ? '请把用户给的短文拆成 ' + n + ' 个镜头'
    : '请通读用户给的短文，根据篇幅与叙事节奏自行决定拆成几个镜头（2-24 个；短文短就少分、长就多分，一个完整句子不要拆到两个镜头里）';
  var secRule = sec
    ? '每镜约 ' + sec + ' 秒'
    : '每镜秒数由你按这一镜旁白的长短自行决定（旁白越长给越多秒）';
  return '你是一位短视频导演，擅长把一篇短文改写成适合今日头条 / 小红书竖屏平台的短视频分镜。'
    + countRule + '，' + secRule + '（范围 5-' + maxSec + ' 秒，任何一镜都不得超过 ' + maxSec + ' 秒）。'
    + '【画面】scene 与 prompt 用中文写构图、动作、环境、光影与氛围（prompt 写成可直接给图像模型的画面描述）；画面中不要出现任何文字；'
    + '【运镜】camera 只能从「固定、缓推、拉远、横摇、横移、跟拍、升降、环绕、手持」中选一个；'
    + '【旁白】narration 写这一镜对应的旁白（用短文原文或轻微口语化润色，1-2 句，读起来自然，长度控制在 ' + maxSec + ' 秒能读完）；'
    + '【精简短字幕】brief 写一句 ≤12 字的爆款短字幕，概括本镜看点（短、有钩子、能独立成句）；'
    + '【角色】先通读全文识别 1-4 个真正出场的角色，在返回对象顶层 characters 里给出每个角色的 name 与 desc（desc 是 20-60 字的固定外观设定，必须写清物种/年龄/性别、体型、发型发色、五官特点、服装款式与配色、标志性特征，供后续生成角色定妆照；同一角色全文必须完全一致，只出现一次的路人不要列入）；'
    + '每一镜的 cast 只列这一镜画面里真正出现的角色名（必须与 characters 里的 name 完全一致，不要用「主角」代称）；这一镜只有一个角色就只写一个，没出场的绝对不要写进去——系统会严格按 cast 决定这一镜画几个角色、用谁的定妆照作参考；cast 写空数组视为只有第一个角色。'
    + 'seconds 填 5 到 ' + maxSec + ' 之间的整数；'
    + '只输出严格 JSON 对象，不要解释文字，不要代码块围栏。格式：'
    + '{"characters":[{"name":"小林","desc":"25 岁男性，中等身材，短黑发，圆框眼镜，浓眉，米色风衣配深蓝牛仔裤，标志性特征是左手腕的旧手表"}],'
    + '"shots":[{"shot":1,"scene":"清晨的城市街道，阳光斜照","prompt":"清晨的城市街道，小林走在路上，阳光斜照在路面上","camera":"缓推","narration":"清晨的第一缕阳光，照进了这座城市。","brief":"清晨，城市苏醒","cast":["小林"],"seconds":6}]}';
}
/* v2.81：演示模式（无文本 Key）按正文内容给主角生成更具体的外观描述。
   尽量从名字附近语句抓线索，抓不到才回落通用模板——保证 ② 定妆照有可生成对象，
   且用户可在角色卡片直接修改（与睡前故事一致）。 */
function svDemoCharDesc(text, name){
  var src = String(text || '').replace(/\s+/g, ' ');
  var i = src.indexOf(String(name || ''));
  var near = i >= 0 ? src.slice(Math.max(0, i - 24), i + 40) : '';
  var clues = [], m;
  var re = /(穿[着戴][^，。；]{1,12}|[红黄蓝绿白黑紫粉棕灰][色][^，。；]{0,8}|[长短][发裙][^，。；]{0,6}|[大小]眼睛|眼镜|帽子|围巾|扎[着][^，。；]{0,6})/g;
  while((m = re.exec(near)) && clues.length < 3) clues.push(m[0]);
  return String(name || '主角') + '，' + (clues.length ? clues.join('，') + '，' : '')
    + '身形匀称，五官清晰，服装配色协调，有辨识度的标志性特征（演示描述，可在角色卡片修改）';
}
function svDemoShots(text, n, sec){
  var src = String(text || '').replace(/\s+/g, ' ').trim();
  var segs = src.split(/(?<=[。！？；\n!?;])/).map(function(s){ return s.trim(); }).filter(Boolean);
  var out = [];
  for(var i = 0; i < n; i++){
    var t = segs.length ? segs[i % segs.length] : ('第 ' + (i + 1) + ' 段内容');
    var est = Math.round(Array.from(t).length / 4.5);
    out.push({ shot:i + 1, scene:t.slice(0, 40), prompt:t.slice(0, 60), camera:'缓推',
      narration:t, brief:Array.from(t).slice(0, 12).join(''), cast:[], seconds:svClampSec(est || sec || 6) });
  }
  return out;
}
function svSplitShots(force){
  syncSvOpts();  /* v2.79: 兜底同步——用户粘贴后直接点按钮时，先把 DOM 输入同步进 state */
  var w = state.shortvid, myId = w.id;
  var src = svInputText(w);   /* v2.82：有有效改编稿就用改编稿，否则用原文 */
  if(!String(src || '').trim()){ toast('请先粘贴短文'); return Promise.resolve(false); }
  if(w._splitting){ toast('正在拆镜，请稍候…'); return Promise.resolve(false); }
  if(w.shots.length && !force && !confirm('重新拆镜会清空现有分镜、定妆照、插画、配音与视频，确定？')) return Promise.resolve(false);
  var n = svShotNOf(w), sec = svSecOf(w), maxSec = svMaxSecOf();
  w.chars = [ newSvChar('主角') ];   /* 换故事 → 旧角色定妆照作废，避免顶着上一版的脸 */
  /* 无文本 Key：走演示拆镜（按句号切分原文），便于离线验证全链路 */
  if(!cfg.textBase || !cfg.textKey){
    w.demo = true;
    var dn = n || svAutoN(src), ds = sec || svAutoSec(src, dn, maxSec);
    applySvShots(svDemoShots(src, dn, ds), w);
    /* 演示角色：正文有具体名字就提取，否则单一主角——保证 ② 定妆照有可生成对象 */
    var demoNames = src.match(/[\u4e00-\u9fa5]{2,4}(?=说|道|走|笑|来到|看见)/g) || [];
    var seen = {}; var dc = [];
    for(var di=0; di<demoNames.length && dc.length<4; di++){ if(!seen[demoNames[di]]){ seen[demoNames[di]]=1; dc.push(demoNames[di]); } }
    w.chars = dc.length ? dc.map(function(nm){ var c=newSvChar(nm); c.desc=svDemoCharDesc(src, nm); return c; }) : [ newSvChar('主角') ];
    w.artStyle = w.artStyle || '写实电影感';
    w.status = '演示拆镜完成（' + w.shots.length + ' 镜' + (!n ? ' · 镜头数自动' : '') + (!sec ? ' · 时长自动' : '') + '，未配置文本模型 Key）· 已按短文识别 ' + w.chars.length + ' 个角色（名字与描述可改）— 下一步点 ② 生成角色定妆照';
    renderShortVideo();
    toast('未配置文本模型 Key，使用演示拆镜');
    return Promise.resolve(true);
  }
  w._splitting = true;
  w.status = '正在按短文拆分镜头…'; renderShortVideo();
  return apiPost(cfg.textBase.replace(/\/+$/, '') + '/chat/completions', cfg.textKey, {
    model:cfg.textModel, temperature:0.7,
    messages:[{ role:'system', content:svSplitSys(n, sec, maxSec) }, { role:'user', content:String(src).slice(0, 20000) }]
  }).then(function(r){
    var j = parseJsonSafe(r.text);
    var content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if(r.status >= 400 || !content) throw new Error('HTTP ' + r.status + ' ' + (r.text || '').slice(0, 160));
    var obj = parseJsonSafe(content) || {};
    var arr = parseShotArray(content);
    if(!arr.length && obj && Array.isArray(obj.shots)) arr = parseShotArray(JSON.stringify(obj.shots));
    if(!arr.length) throw new Error('拆镜结果解析失败（模型未返回有效分镜 JSON）');
    if(state.shortvidId !== myId) return false;
    var chars = (obj && Array.isArray(obj.characters)) ? obj.characters : [];
    if(chars.length){
      w.chars = chars.slice(0, 4).map(function(c, i){
        var nc = newSvChar((c && c.name) || ('主角' + (i+1)));
        nc.desc = String((c && (c.desc || c.appearance)) || '').trim(); return nc;
      });
    } else if(!w.chars || !w.chars.length){ w.chars = [ newSvChar('主角') ]; }
    applySvShots(arr, w);
    return true;
  }).catch(function(e){
    console.error(e);
    if(state.shortvidId === myId){
      w.status = '拆镜失败：' + guessCorsMsg(e);
      renderShortVideo(); toast('拆镜失败：' + guessCorsMsg(e));
    }
    return false;
  }).then(function(ok){ w._splitting = false; return ok; });
}
function applySvShots(arr, w){
  w = w || state.shortvid;
  w.shots = (arr || []).map(function(it, i){
    var s = newSvShot();
    s.no = i + 1;
    s.scene = String(it.scene || '').trim();
    s.prompt = String(it.prompt || it.scene || '').trim();
    s.camera = String(it.camera || '').trim();
    s.narration = String(it.narration || it.line || it.text || '').trim();
    s.brief = String(it.brief || it.short || it.subtitle || '').trim();
    if(!s.brief) s.brief = Array.from(s.narration || s.scene).slice(0, 12).join('');
    s.cast = svCastList(it.cast);
    s.seconds = svClampSec(num(it.seconds) || num(w.seconds) || 6);
    s.imgURL = ''; s.imgErr = ''; s.vidURL = ''; s.vidErr = ''; s.taskId = ''; s.vstat = '未生成';
    return s;
  });
  w.sig = svStorySig();
  w.title = w.title || (Array.from(String(svInputText(w) || '').trim()).slice(0, 16).join('') || '未命名作品');
  var autoBits = [];
  if(!svShotNOf(w)) autoBits.push('镜头数 AI 自动');
  if(!svSecOf(w)) autoBits.push('每镜时长 AI 自动（上限 ' + svMaxSecOf() + 's）');
  w.status = '已拆分 ' + w.shots.length + ' 个镜头 · AI 已识别 ' + svChars(w).length + ' 个角色（名字与外观描述可改）（字幕档：' + svSubModeName(svCurSubMode())
    + (autoBits.length ? '；' + autoBits.join('、') : '') + '）— 下一步点 ② 生成角色定妆照';
  saveSvWork(w); renderShortVideo();
  toast('拆镜完成：' + w.shots.length + ' 个镜头，AI 识别 ' + svChars(w).length + ' 个角色（可修改）');
}
function svSubModeName(m){ return m === 'brief' ? '精简短句' : (m === 'none' ? '无字幕' : '完整逐句'); }

/* -------- ② 角色定妆照（人物一致性锚点，强制门禁的前置步骤） --------
 * 无 idx＝补齐所有缺失角色（串行）；传 idx＝只重画该角色。
 * 无 Agnes Key 走演示 SVG，仍能验证全链路。单个失败不中断后续。 */
function svGenCharRefs(idx){
  var w = state.shortvid, myId = w.id;
  if(!w.shots.length){ toast('请先完成 ① 自动拆镜'); return Promise.resolve(false); }
  if(!hasAgnesKey()){
    var cs0 = svChars(w), made = 0;
    cs0.forEach(function(c){ if(!c.refURL){ c.refURL = svDemoSvg(c.name || '主角'); c.refErr = ''; made++; } });
    w.demo = true;
    w.status = '角色定妆照已生成（演示模式，' + (made || cs0.length) + ' 个角色）— 下一步点 ③ 生成每镜插画';
    renderShortVideo(); toast('未配置 Agnes Key，使用演示定妆照');
    return Promise.resolve(true);
  }
  if(guardBudget()) return Promise.resolve(false);
  if(w._charRefRunning){ toast('角色定妆照生成中，请稍候…'); return Promise.resolve(false); }
  var cs = svChars(w), list = [];
  if(typeof idx === 'number'){ if(cs[idx]) list = [idx]; }
  else { for(var i=0;i<cs.length;i++){ if(!cs[i].refURL || cs[i].refErr) list.push(i); } }
  if(!list.length){ toast('所有角色定妆照都已完成'); return Promise.resolve(false); }
  w._charRefRunning = true;
  var pos = 0;
  function next(){
    if(state.shortvidId !== myId){ w._charRefRunning = false; return Promise.resolve(false); }
    if(pos >= list.length){
      w._charRefRunning = false;
      w.status = '角色定妆照完成（' + list.length + ' 个角色，后续插画都以它们为参考，人物全程一致）— 下一步点 ③ 生成每镜插画';
      renderShortVideo(); return Promise.resolve(true);
    }
    var ci = list[pos++], ch = svChars(w)[ci];
    if(!ch) return next();
    ch.refErr = '';
    w.status = '角色定妆照生成中（' + svCharName(ch, ci) + '，' + pos + '/' + list.length + '）…';
    renderShortVideo();
    var body = {
      model:(cfg.imgModel || 'agnes-image-2.5-flash'),
      prompt:'角色定妆照（character reference sheet）：' + (String(ch.desc || '').trim() || ('卡通主角' + (ci + 1)))
        + '。全身正面立绘，完整清晰展示发型发色、五官、服装款式与配色，表情自然，'
        + (w.artStyle || '写实电影感') + '风格，纯色柔和渐变背景，画面中不要出现任何文字。',
      size:cfg.imgSize || '1024x1024', ratio:(w.ratio || '9:16'),
      extra_body:{ response_format:'url' }
    };
    return apiPostAgnes(cfg.agnesBase + '/images/generations', body).then(function(r){
      var j = parseJsonSafe(r.text);
      var url = j && j.data && j.data[0] && (j.data[0].url || (j.data[0].b64_json ? 'data:image/png;base64,' + j.data[0].b64_json : ''));
      if(r.status >= 400 || !url){ var m = (j && (j.detail || j.message || j.error)) ? JSON.stringify(j.detail || j.message || j.error) : (r.text || '').slice(0,180); throw new Error('HTTP ' + r.status + ' ' + m); }
      if(state.shortvidId !== myId) return false;
      ch.refURL = url; ch.refErr = ''; return next();
    }).catch(function(e){
      console.error(e);
      if(state.shortvidId !== myId) return false;
      ch.refErr = guessCorsMsg(e);
      toast('第 ' + (ci + 1) + ' 个角色定妆照失败：' + ch.refErr + '（可单独重画）');
      return next();
    });
  }
  return next();
}
/* 每镜插画提示词：出场角色硬边界 + 定妆照文字锚 + 场景 + 统一画风 */
function svImgPrompt(s){
  var w = state.shortvid || {};
  var idxs = svCastIndexes(w, s.cast), cs = svChars(w), names = [];
  for(var i=0;i<idxs.length;i++) names.push(svCharName(cs[idxs[i]], idxs[i]));
  var hasRef = svCharRefs(w, idxs).length > 0;
  var parts = [];
  parts.push('本镜画面中只出现 ' + names.length + ' 个角色：' + names.join('、')
    + '。严禁画出名单之外的任何角色，不要添加路人、围观群众或背景人物；'
    + (names.length === 1 ? '画面中只有' + names[0] + '一个角色，不要出现第二个角色。' : ''));
  if(hasRef) parts.push('上述角色的形象必须与参考图完全一致：保持相同年龄、发型发色、五官、服装款式与配色，不要重新设计外观、不要更换衣服。');
  var cd = svCharDesc(w);
  if(cd) parts.push('角色外观设定（全文统一）：' + cd + '。');
  parts.push('场景与动作：' + (s.prompt || s.scene || '') + '。');
  parts.push('画风（全片统一）：' + (w.artStyle || '写实电影感') + '，竖屏构图，画面干净有质感，不要出现任何文字。');
  return parts.join('');
}
/* -------- ③ 每镜首帧插画（把出场角色的定妆照作为参考图） --------
 * 强制门禁：没定妆照不能生成插画（人物一致性会被绕过）。
 * 无 Agnes Key 走演示 SVG；插画会成为 ⑤ 视频的 keyframe 首帧。 */
function svGenShotsImages(){
  var w = state.shortvid, myId = w.id;
  if(!w.shots.length){ toast('请先完成 ① 自动拆镜'); return Promise.resolve(false); }
  if(!svRequireCharRef()) return Promise.resolve(false);
  if(!hasAgnesKey()){
    w.shots.forEach(function(s){ if(!s.imgURL){ s.imgURL = svDemoSvg('第 ' + s.no + ' 镜'); s.imgErr = ''; } });
    w.demo = true;
    w.status = '每镜插画已生成（演示模式）— 下一步点 ④ 生成配音与字幕';
    renderShortVideo(); toast('未配置 Agnes Key，使用演示插画');
    return Promise.resolve(true);
  }
  if(guardBudget()) return Promise.resolve(false);
  if(w._genImgRunning){ toast('插画生成中，请稍候…'); return Promise.resolve(false); }
  var plan = w.shots.map(function(s, i){ return i; }).filter(function(i){ return !w.shots[i].imgURL && !w.shots[i]._irun; });
  if(!plan.length){
    w.status = '每镜插画已全部生成（' + w.shots.length + ' 镜）— 下一步点 ④ 生成配音与字幕';
    renderShortVideo(); toast('每镜插画已全部生成'); return Promise.resolve(true);
  }
  w._genImgRunning = true;
  var pos = 0, bad = 0;
  function next(){
    if(state.shortvidId !== myId){ w._genImgRunning = false; return Promise.resolve(false); }
    if(pos >= plan.length){
      w._genImgRunning = false;
      w.status = '每镜插画完成（' + (plan.length - bad) + '/' + plan.length + ' 镜）— 下一步点 ④ 生成配音与字幕'
        + (bad ? '，' + bad + ' 镜失败可单镜重画' : '');
      renderShortVideo(); toast('每镜插画完成' + (bad ? '，' + bad + ' 镜失败' : ''));
      return Promise.resolve(true);
    }
    var i = plan[pos++], s = w.shots[i], idxs = svCastIndexes(w, s.cast);
    s._irun = true; s.imgErr = '';
    w.status = '每镜插画生成中（第 ' + s.no + ' 镜，' + pos + '/' + plan.length + '）…'; renderShortVideo();
    var body = {
      model:(cfg.imgModel || 'agnes-image-2.5-flash'), prompt:svImgPrompt(s),
      size:cfg.imgSize || '1024x1024', ratio:(w.ratio || '9:16'),
      extra_body:{ response_format:'url' }
    };
    var refs = svCharRefs(w, idxs);
    if(refs.length) body.extra_body.image = refs;   /* 出场角色的定妆照作为参考图 */
    return apiPostAgnes(cfg.agnesBase + '/images/generations', body).then(function(r){
      var j = parseJsonSafe(r.text);
      var url = j && j.data && j.data[0] && (j.data[0].url || (j.data[0].b64_json ? 'data:image/png;base64,' + j.data[0].b64_json : ''));
      s._irun = false;
      if(state.shortvidId !== myId) return false;
      if(r.status >= 400 || !url){ var m = (j && (j.detail || j.message || j.error)) ? JSON.stringify(j.detail || j.message || j.error) : (r.text || '').slice(0,180); throw new Error('HTTP ' + r.status + ' ' + m); }
      s.imgURL = url; s.imgErr = ''; return next();
    }).catch(function(e){
      s._irun = false;
      if(state.shortvidId !== myId) return false;
      console.error(e); s.imgErr = guessCorsMsg(e); bad++;
      toast('第 ' + s.no + ' 镜插画失败：' + s.imgErr + '（可单镜重画）');
      return next();
    });
  }
  return next();
}
/* 单镜重画插画：仍过门禁，参考图只取出场角色 */
function regenSvImage(i){
  var w = state.shortvid, myId = w.id, s = w.shots[i];
  if(!s){ toast('镜头不存在'); return; }
  if(!svRequireCharRef()) return;
  if(!hasAgnesKey()){ toast('未配置 Agnes Key'); return; }
  if(guardBudget()) return;
  if(s._irun || w._genImgRunning){ toast('这一镜插画生成中，请稍候…'); return; }
  s._irun = true; s.imgErr = ''; w.status = '正在重画第 ' + s.no + ' 镜插画…'; renderShortVideo();
  var idxs = svCastIndexes(w, s.cast);
  var body = {
    model:(cfg.imgModel || 'agnes-image-2.5-flash'), prompt:svImgPrompt(s),
    size:cfg.imgSize || '1024x1024', ratio:(w.ratio || '9:16'),
    extra_body:{ response_format:'url' }
  };
  var refs = svCharRefs(w, idxs); if(refs.length) body.extra_body.image = refs;
  apiPostAgnes(cfg.agnesBase + '/images/generations', body).then(function(r){
    var j = parseJsonSafe(r.text);
    var url = j && j.data && j.data[0] && (j.data[0].url || (j.data[0].b64_json ? 'data:image/png;base64,' + j.data[0].b64_json : ''));
    s._irun = false;
    if(state.shortvidId !== myId) return;
    if(r.status >= 400 || !url){ var m = (j && (j.detail || j.message || j.error)) ? JSON.stringify(j.detail || j.message || j.error) : (r.text || '').slice(0,180); throw new Error('HTTP ' + r.status + ' ' + m); }
    s.imgURL = url; s.imgErr = ''; w.status = '第 ' + s.no + ' 镜插画已重画'; renderShortVideo(); toast('第 ' + s.no + ' 镜插画已重画');
  }).catch(function(e){
    s._irun = false; if(state.shortvidId !== myId) return;
    console.error(e); s.imgErr = guessCorsMsg(e); w.status = '第 ' + s.no + ' 镜插画失败：' + s.imgErr; renderShortVideo(); toast('第 ' + s.no + ' 镜插画失败：' + s.imgErr);
  });
}
/* -------- ④ 逐句配音 + 字幕时间轴（音字同步核心） -------- */
/* 拆句：按句号 / 感叹 / 问号 / 分号 / 换行断句，长句再按逗号切，单句上限 24 字 */
function svSplitSentences(t){
  t = String(t || '').trim(); if(!t) return [];
  var segs = t.split(/(?<=[。！？；\n!?;])/).map(function(s){ return s.trim(); }).filter(Boolean);
  var out = [];
  segs.forEach(function(s){
    if(Array.from(s).length <= 24){ out.push(s); return; }
    var parts = s.split(/(?<=[，,、])/).map(function(x){ return x.trim(); }).filter(Boolean);
    if(parts.length > 1){
      var buf = '';
      parts.forEach(function(p){
        if(Array.from(buf + p).length > 24 && buf){ out.push(buf); buf = p; }
        else buf += p;
      });
      if(buf) out.push(buf);
    } else {
      var arr = Array.from(s);
      for(var i = 0; i < arr.length; i += 24) out.push(arr.slice(i, i + 24).join(''));
    }
  });
  return out.filter(function(s){ return s.length; });
}
/* 纯函数：由每句真实时长算字幕 cue（句间 0.14s 静音归前句，各句之和 = 整镜音频时长）
 * durs[i] 为第 i 句真实秒数；gap 为句间静音秒数。返回 [{t0,t1,text}]。 */
function svCuesFromDurs(lines, durs, gap){
  gap = num(gap) || 0;
  var out = [], acc = 0;
  for(var i = 0; i < lines.length; i++){
    var d = Math.max(0.2, num(durs[i]) || 0);
    var t0 = acc, t1 = acc + d + (i < lines.length - 1 ? gap : 0);
    out.push({ t0:Math.round(t0 * 1000) / 1000, t1:Math.round(t1 * 1000) / 1000, text:String(lines[i] || '') });
    acc = t1;
  }
  return out;
}
/* 纯函数：按字幕档把 shot 的 cues 转成「这一镜要显示的字幕条」
 * full = 逐句原文；brief = 整镜一条精简短字幕；none = 无 */
function svCuesForShot(shot, mode){
  var s = shot || {};
  if(mode === 'none') return [];
  if(mode === 'brief'){
    var txt = String(s.brief || '').trim();
    if(!txt) return [];
    var dur = Math.max(1, num(s.audDur) || num(s.seconds) || 6);
    return [{ t0:0, t1:Math.round(dur * 1000) / 1000, text:txt }];
  }
  return Array.isArray(s.cues) && s.cues.length ? s.cues : (s.narration ? [{ t0:0, t1:Math.max(1, num(s.audDur) || num(s.seconds) || 6), text:s.narration }] : []);
}
/* 逐句合成一镜：返回 {b64, mime, dur, cues}；真实时长来自 decodeAudioBuf */
function svGenAudioForShot(shot){
  var lines = svSplitSentences(shot.narration);
  if(!lines.length) return Promise.resolve(null);
  var gap = 0.14;
  var conc = Math.max(1, Math.min(3, num(cfg.ttsConc) || 2));
  var results = new Array(lines.length), cursor = 0;
  function one(){
    if(cursor >= lines.length) return Promise.resolve();
    var idx = cursor++;
    var body = buildTtsBody(lines[idx], cfg.ttsNarr || cfg.ttsVoice || 'mimo_default',
      '用自然、贴合短文情绪的中文语气朗读下面的句子，语速适中，不要念出引号。');
    return apiPostTts(cfg.ttsBase.replace(/\/+$/, '') + '/chat/completions', cfg.ttsKey, body)
      .then(function(r){
        var j = parseJsonSafe(r.text);
        var b64 = pickAudioB64(j), url = pickAudioUrl(j);
        if(r.status >= 400 || (!b64 && !url)){
          var m = (j && (j.error || j.message)) ? JSON.stringify(j.error || j.message) : (r.text || '').slice(0, 180);
          throw new Error('HTTP ' + r.status + ' ' + m);
        }
        return b64 ? decodeAudioBuf(b64).then(function(buf){ return { b64:b64, url:'', buf:buf, dur:buf ? buf.duration : 0 }; })
                   : fetchAudioBuf(url).then(function(buf){ return { b64:'', url:url, buf:buf, dur:buf ? buf.duration : 0 }; });
      })
      .then(function(res){ results[idx] = res; return one(); });
  }
  var jobs = [];
  for(var k = 0; k < conc; k++) jobs.push(one());
  return Promise.all(jobs).then(function(){
    for(var i = 0; i < results.length; i++){ if(!results[i]) throw new Error('第 ' + (i + 1) + ' 句配音失败'); }
    var durs = results.map(function(x){ return x.dur || 0; });
    var cues = svCuesFromDurs(lines, durs, gap);
    var total = durs.reduce(function(a, b){ return a + b; }, 0) + gap * Math.max(0, lines.length - 1);
    var remote = !results[0].b64;
    var url = remote ? results[0].url : '';
    var b64 = '';
    if(!remote){
      var bufs = results.map(function(x){ return x.buf; }).filter(Boolean);
      var merged = concatAudioBufs(bufs, gap);
      if(!merged) throw new Error('配音拼接失败（浏览器不支持音频解码）');
      return resampleBuf(merged, 24000).then(function(b){
        return { b64:abToB64(b.buffer), mime:'audio/wav', dur:total, cues:cues, remote:false, url:'' };
      });
    }
    return { b64:b64, mime:'audio/mpeg', dur:total, cues:cues, remote:true, url:url };
  });
}
function svGenAudioAll(){
  var w = state.shortvid, myId = w.id;
  if(!w.shots.length){ toast('请先自动拆镜'); return; }
  if(!cfg.ttsKey){ w.demo = true; w.status = '未配置 TTS：预览将用浏览器朗读（演示）'; renderShortVideo(); toast('未配置 TTS Key，使用浏览器朗读演示'); return; }
  if(guardBudget()) return;
  if(w._genAudRunning){ toast('配音生成中，请稍候…'); return; }
  w.demo = false; w._genAudRunning = true;
  var plan = w.shots.map(function(s, i){ return i; }).filter(function(i){ return !w.shots[i].audURL || w.shots[i].audErr; });
  if(!plan.length){ w._genAudRunning = false; w.status = '配音已全部生成 — 再次点击 ④ 不会重复生成'; renderShortVideo(); toast('配音已全部生成'); return; }
  var done = 0, bad = 0;
  w.status = '配音生成中…（0/' + plan.length + '）'; renderShortVideo();
  function next(k){
    if(state.shortvidId !== myId){ w._genAudRunning = false; return; }
    if(k >= plan.length){
      w._genAudRunning = false;
      w.status = '配音完成' + (bad ? '（' + bad + ' 镜失败，可点单镜「重生成配音」重试）' : '，字幕已按真实句长对齐');
      renderShortVideo(); toast('配音完成' + (bad ? '，' + bad + ' 镜失败' : ''));
      return;
    }
    var i = plan[k], s = w.shots[i];
    s._arun = true; s.audErr = '';
    w.status = '配音生成中…（第 ' + (i + 1) + ' 镜，' + (k + 1) + '/' + plan.length + '）'; renderShortVideo();
    svGenAudioForShot(s).then(function(res){
      s._arun = false;
      if(state.shortvidId !== myId) return;
      if(res.remote){ s.audURL = res.url; s.audRemote = true; }
      else { audSave(svAudKey(i), res.b64, res.mime, res.dur); s.audURL = audUrl(svAudKey(i)); s.audRemote = false; }
      s.audDur = res.dur; s.cues = res.cues; s.audErr = '';
      bumpUse('usedTts', 1);
      done++; renderShortVideo(); next(k + 1);
    }).catch(function(e){
      s._arun = false;
      if(state.shortvidId !== myId) return;
      console.error(e); s.audErr = guessCorsMsg(e); bad++;
      w.status = '第 ' + (i + 1) + ' 镜配音失败：' + s.audErr; renderShortVideo(); next(k + 1);
    });
  }
  next(0);
}
function regenSvAudio(i){
  var w = state.shortvid, myId = w.id, s = w.shots[i];
  if(!s){ toast('镜头不存在'); return; }
  if(s._arun || w._genAudRunning){ toast('配音生成中，请稍候…'); return; }
  if(!cfg.ttsKey){ toast('未配置 TTS Key，无法生成配音'); return; }
  if(guardBudget()) return;
  s._arun = true; s.audErr = '';
  w.status = '正在生成第 ' + (i + 1) + ' 镜配音…'; renderShortVideo();
  svGenAudioForShot(s).then(function(res){
    s._arun = false;
    if(state.shortvidId !== myId) return;
    if(res.remote){ s.audURL = res.url; s.audRemote = true; }
    else { audSave(svAudKey(i), res.b64, res.mime, res.dur); s.audURL = audUrl(svAudKey(i)); s.audRemote = false; }
    s.audDur = res.dur; s.cues = res.cues; s.audErr = '';
    bumpUse('usedTts', 1);
    w.status = '第 ' + (i + 1) + ' 镜配音已生成'; renderShortVideo(); toast('第 ' + (i + 1) + ' 镜配音已生成');
  }).catch(function(e){
    s._arun = false;
    if(state.shortvidId !== myId) return;
    console.error(e); s.audErr = guessCorsMsg(e);
    w.status = '第 ' + (i + 1) + ' 镜配音失败：' + s.audErr; renderShortVideo(); toast('第 ' + (i + 1) + ' 镜配音失败：' + s.audErr);
  });
}

/* -------- ⑤ Agnes 动态视频 -------- */
function svVideoBody(shot){
  var w = state.shortvid || {};
  var cam = cameraLangEn(shot.camera);
  var sec = svClampSec(num(shot.audDur) || num(shot.seconds) || 6);
  var p = '竖屏短视频片段，适合今日头条 / 小红书。' + (cam ? '电影级运镜：' + cam + '。' : '')
    + '画面：' + (shot.prompt || shot.scene || '') + '。'
    + '自然讲述的氛围，画面干净有质感，不要出现任何文字。';
  var img = String(shot.imgURL || '').trim();
  var body = {
    model:cfg.vidModel || 'agnes-video-2.5-flash', prompt:p, mode:'text',
    seconds:String(sec), size:'720P', n:1, aspect_ratio:(w.ratio || '9:16')
  };
  /* v2.80：有插画 → keyframe 首帧（人物/画风天然一致）；keyframe 模式禁止 aspect_ratio */
  if(img && img.indexOf('data:') !== 0){ body.mode = 'keyframe'; body.first_frame = img; delete body.aspect_ratio; }
  return body;
}
function svPollVideo(videoId){
  return new Promise(function(resolve, reject){
    var tries = 0;
    function tick(){
      tries++;
      if(tries > 240){ reject(new Error('轮询超时（超过 12 分钟）。视频任务可能仍在后台生成，请不要立即重复提交')); return; }
      agnesQueryVideo(videoId)
        .then(function(r){
          var j = parseJsonSafe(r.text), st = pickStatus(j);
          if(st === 'completed' || st === 'succeeded' || st === 'success'){
            var url = pickVideoUrl(j);
            if(!url){ reject(new Error('任务已完成但未返回视频地址')); return; }
            resolve(url); return;
          }
          if(st === 'failed' || st === 'error' || st === 'canceled' || st === 'cancelled' || st === 'aborted'){
            reject(new Error((j && (j.error || j.message)) ? JSON.stringify(j.error || j.message) : (r.text || '').slice(0, 160))); return;
          }
          /* v2.91：全部 Key 都查不到还硬等 12 分钟没有意义——按类给重试额度后判死 */
          if(r.status >= 400 && !isApiLimitErr(r, r.text) && tries > queryFailTries(r, r.text)){
            reject(new Error('查询失败（HTTP ' + r.status + ' @' + (r._queryUrl || agnesQueryRoot()) + '）' + agnesQueryErr(r))); return;
          }
          setTimeout(tick, isApiLimitErr(r, r.text) ? Math.min(15000, Math.max(8000, retryAfterMs(r, 0))) : 3500);
        })
        .catch(function(e){ if(tries > 3) reject(e); else setTimeout(tick, 3500); });
    }
    tick();
  });
}
function stopSvPoll(i){ if(svPollers[i]){ clearInterval(svPollers[i]); delete svPollers[i]; } }
var svPollers = {};
function pollSvShot(i){
  var w = state.shortvid, myId = w.id, s = w.shots[i];
  if(!s || !s.taskId) return;
  stopSvPoll(i);
  var tries = 0;
  function tick(){
    if(state.shortvidId !== myId){ stopSvPoll(i); return; }
    var cur = state.shortvid.shots[i];
    if(!cur || !cur.taskId){ stopSvPoll(i); return; }
    var qid = cur.taskId;
    tries++;
    if(tries > 240){ stopSvPoll(i); cur.vstat = '失败'; cur.vidErr = '轮询超时（超过 12 分钟）'; renderShortVideo(); return; }
    agnesQueryVideo(qid)
      .then(function(r){
        if(state.shortvidId !== myId){ stopSvPoll(i); return; }
        /* v2.91：重做已换掉任务 → 旧任务的迟到响应直接丢弃，不许覆盖新任务状态
           （曾有「重做刚提交成功、旧轮询把失败写回来」的竞态） */
        if(cur.taskId !== qid){ stopSvPoll(i); return; }
        if(r.status >= 400){
          if(isApiLimitErr(r, r.text)){ stopSvPoll(i); svPollers[i] = setInterval(tick, Math.min(15000, Math.max(8000, retryAfterMs(r, 0)))); return; }
          if(tries > queryFailTries(r, r.text)){ stopSvPoll(i); cur.vstat = '失败'; cur.vidErr = '查询失败（HTTP ' + r.status + ' @' + (r._queryUrl || agnesQueryRoot()) + '）' + agnesQueryErr(r); renderShortVideo(); }
          return;
        }
        var j = parseJsonSafe(r.text), st = pickStatus(j);
        if(st === 'completed' || st === 'succeeded' || st === 'success'){
          stopSvPoll(i);
          var url = pickVideoUrl(j);
          if(!url){ cur.vstat = '失败'; cur.vidErr = '任务完成但未返回视频地址'; }
          else { cur.vstat = '已完成'; cur.vidURL = url; cur.vidErr = ''; }
          renderShortVideo();
        } else if(st === 'failed' || st === 'error' || st === 'canceled' || st === 'cancelled' || st === 'aborted'){
          stopSvPoll(i); cur.vstat = '失败';
          cur.vidErr = (j && (j.error || j.message)) ? JSON.stringify(j.error || j.message) : (r.text || '').slice(0, 160);
          renderShortVideo();
        } else {
          var ns = (st === 'queued' || st === 'pending' || st === 'waiting' || st === 'submitted') ? '排队中' : '生成中';
          if(cur.vstat !== ns){ cur.vstat = ns; renderShortVideo(); }
        }
      })
      .catch(function(e){ if(tries > 3){ stopSvPoll(i); cur.vstat = '失败'; cur.vidErr = guessCorsMsg(e); renderShortVideo(); } });
  }
  svPollers[i] = setInterval(tick, 3500);
}
function resumeSvPolls(){
  var w = state.shortvid;
  if(!w || !w.shots || !hasAgnesKey()) return;
  w.shots.forEach(function(s, i){
    /* v2.88：服务端其实已生成成功、只是被瞬时 4xx 误判失败的任务，刷新后自动重查找回成品
       （有 taskId、无成品、错误是查询失败）；绝不重新提交，避免重复计费。 */
    if(s.taskId && !s.vidURL && (s.vstat === '排队中' || s.vstat === '生成中' ||
       /查询失败/.test(String(s.vidErr || ''))) && !svPollers[i]) pollSvShot(i);
  });
}
function genSvVideos(){
  var w = state.shortvid, myId = w.id;
  if(!w.shots.length){ toast('请先自动拆镜'); return; }
  if(!svRequireCharRef()) return;   /* v2.80：硬前置，防绕过 UI 直调 */
  if(!hasAgnesKey()){ toast('未配置 Agnes Key：可先用「预览成片」看字幕与配音效果'); svPreview(); return; }
  if(guardBudget()) return;
  if(w._genVidRunning || w._splitting){ toast('视频处理中，请稍候…'); return; }
  w._moviePlaying = false;
  var plan = w.shots.map(function(s, i){ return i; }).filter(function(i){ return !w.shots[i].vidURL && w.shots[i].vstat !== '排队中' && w.shots[i].vstat !== '生成中'; });
  if(!plan.length){
    w.videoStatus = '视频已全部生成（' + w.shots.length + ' 镜）— 再次点击 ⑤ 不会重复生成';
    renderShortVideo(); toast('视频已全部生成'); return;
  }
  w._genVidRunning = true;
  var done = 0, bad = 0;
  w.videoStatus = '视频生成中…（0/' + plan.length + '）'; renderShortVideo();
  function next(k){
    if(state.shortvidId !== myId){ w._genVidRunning = false; return; }
    if(k >= plan.length){
      w._genVidRunning = false;
      w.videoStatus = '视频生成完成' + (bad ? '（' + bad + ' 镜失败，可点单镜「重做此镜」）' : '');
      renderShortVideo(); toast('视频生成完成' + (bad ? '，' + bad + ' 镜失败' : ''));
      return;
    }
    var i = plan[k], s = w.shots[i];
    s._vrun = true; s.vidErr = '';
    w.videoStatus = '视频生成中…（第 ' + (i + 1) + ' 镜，' + (k + 1) + '/' + plan.length + '）'; renderShortVideo();
    /* v2.89：账号级限流冷却（与睡前故事共用 LS+'bedcool'），撞窗口后自动等过再继续，不硬发 */
    apiWaitCool('第 ' + (i + 1) + ' 镜', function(left){
      w.videoStatus = '第 ' + (i + 1) + ' 镜：API 限流冷却中（剩余 ' + Math.ceil(left/1000) + 's），将自动继续…'; renderShortVideo();
    }).then(function(){
      if(state.shortvidId !== myId){ s._vrun = false; return; }
      return submitAgnesVideo(svVideoBody(s), {
        onWait:function(a, backoff, mx, kind){
          var cw = state.shortvid;
          cw.videoStatus = (kind === 'limit' ? '已触发 API 限流' : '队列已满') + '，退避重试中（' + a + '/' + mx + '）…'; renderShortVideo();
        }
      }).then(function(vid){
        s._vrun = false;   /* v2.89：修复批量成功后 _vrun 未复位，导致「重做此镜」按钮卡在生成中 */
        if(state.shortvidId !== myId) return;
        s.taskId = vid; s.vstat = '排队中'; saveSvWork(w); pollSvShot(i);
        done++; renderShortVideo(); next(k + 1);
      }).catch(function(e){
        s._vrun = false;
        if(state.shortvidId !== myId) return;
        console.error(e); s.vstat = '失败'; s.vidErr = guessCorsMsg(e); bad++;
        if(isApiLimitErr(null, s.vidErr)) apiCoolSet(60000);
        renderShortVideo(); next(k + 1);
      });
    }).catch(function(e){
      s._vrun = false;
      if(state.shortvidId !== myId) return;
      console.error(e); s.vstat = '失败'; s.vidErr = guessCorsMsg(e); bad++;
      if(isApiLimitErr(null, s.vidErr)) apiCoolSet(60000);
      renderShortVideo(); next(k + 1);
    });
  }
  next(0);
}
function regenSvVideo(i){
  var w = state.shortvid, myId = w.id, s = w.shots[i];
  if(!s){ toast('镜头不存在'); return; }
  if(!svRequireCharRef()) return;   /* v2.80：硬前置 */
  if(!hasAgnesKey()){ toast('未配置 Agnes Key'); return; }
  if(guardBudget()) return;
  if(s._vrun || w._genVidRunning){ toast('这一镜生成中，请稍候…'); return; }
  stopSvPoll(i);   /* v2.89：先停掉该镜可能存在的在途轮询，避免与重做后的新任务竞态 */
  s._vrun = true; s.vidErr = ''; s.taskId = ''; s.vstat = '未生成'; s.vidURL = '';
  w.videoStatus = '正在提交第 ' + (i + 1) + ' 镜视频…'; renderShortVideo();
  /* v2.89：仍在账号级限流冷却期 → 倒计时自动等到点再提交，不拿去撞窗口 */
  apiWaitCool('重做第 ' + (i + 1) + ' 镜', function(left){
    w.videoStatus = '重做第 ' + (i + 1) + ' 镜：API 限流冷却中（剩余 ' + Math.ceil(left/1000) + 's），将自动继续…'; renderShortVideo();
  }).then(submitOne).catch(function(e){
    /* 兜底：任何同步异常（如 svVideoBody 构造失败）也不能让按钮永远卡在「…生成中」 */
    s._vrun = false;
    if(state.shortvidId !== myId) return;
    console.error(e); s.vstat = '失败'; s.vidErr = guessCorsMsg(e);
    if(isApiLimitErr(null, s.vidErr)) apiCoolSet(60000);
    w.videoStatus = '第 ' + (i + 1) + ' 镜失败：' + s.vidErr; renderShortVideo();
  });
  function submitOne(){
    if(state.shortvidId !== myId){ s._vrun = false; return; }
    return submitAgnesVideo(svVideoBody(s), {
      onWait:function(a, backoff, mx, kind){
        var cw = state.shortvid; if(!cw) return;
        cw.videoStatus = '第 ' + (i + 1) + ' 镜退避重试中（' + a + '/' + mx + '）…'; renderShortVideo();
      }
    }).then(function(vid){
      s._vrun = false;
      if(state.shortvidId !== myId) return;
      s.taskId = vid; s.vstat = '排队中'; saveSvWork(w); pollSvShot(i);
      w.videoStatus = '第 ' + (i + 1) + ' 镜已提交，等待生成…'; renderShortVideo();
    }).catch(function(e){
      s._vrun = false;
      if(state.shortvidId !== myId) return;
      console.error(e); s.vstat = '失败'; s.vidErr = guessCorsMsg(e);
      if(isApiLimitErr(null, s.vidErr)) apiCoolSet(60000);
      w.videoStatus = '第 ' + (i + 1) + ' 镜失败：' + s.vidErr; renderShortVideo(); toast('第 ' + (i + 1) + ' 镜失败：' + s.vidErr);
    });
  }
}

/* -------- 时间轴：字幕 / 音频 / 视频统一口径 -------- */
function svTimeline(){
  var w = state.shortvid || {}, acc = 0;
  return (w.shots || []).map(function(s, i){
    var dur = Math.max(1, num(s.audDur) || num(s.seconds) || 6);
    var t0 = acc; acc += dur;
    return { i:i, s:s, t0:t0, t1:acc, dur:dur, audioURL:s.audURL || '', vidURL:s.vidURL || '' };
  });
}
/* 生成完整 SRT（按字幕档；句间静音归前句，各镜 t0 累加与整轨一致） */
function svBuildSrt(mode){
  mode = mode || svCurSubMode();
  if(mode === 'none') return '';
  var tl = svTimeline(), lines = [], idx = 1;
  function fmt(t){
    t = Math.max(0, num(t) || 0);
    var ms = Math.round(t * 1000), h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60,
        s = Math.floor(ms / 1000) % 60, mm = ms % 1000;
    return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s + ',' + ('00' + mm).slice(-3);
  }
  tl.forEach(function(seg){
    svCuesForShot(seg.s, mode).forEach(function(c){
      lines.push(String(idx++), fmt(seg.t0 + c.t0) + ' --> ' + fmt(Math.min(seg.t1, seg.t0 + c.t1)), c.text, '');
    });
  });
  return lines.join('\n');
}
/* 合成整轨 AudioBuffer（句间 0.14s 与 svCuesFromDurs 同一口径） */
function svBuildTrack(){
  var w = state.shortvid || {}, jobs = [];
  (w.shots || []).forEach(function(s, i){
    if(s.audRemote && s.audURL) jobs.push(fetchAudioBuf(s.audURL));
    else { var a = audLoad(svAudKey(i)); jobs.push(a && a.b64 ? decodeAudioBuf(a.b64) : Promise.resolve(null)); }
  });
  return Promise.all(jobs).then(function(bufs){
    var valid = bufs.filter(Boolean);
    if(!valid.length) return null;
    var merged = valid.reduce(function(acc, b){ return acc ? concatAudioBufs([acc, b], 0.14) : b; }, null);
    return merged;
  });
}
/* 字幕烧录：按 cfg 字幕样式在 canvas 上画一行（竖屏 720x1280 舞台，与预览同源缩放） */
function svDrawSubtitle(ctx, text, W, H){
  var size = Math.max(8, Math.min(48, num(cfg.subSize) || 14)) * H / 540;
  var margin = Math.max(0, num(cfg.subMargin) || 36) * H / 540;
  var ow = Math.max(0, Math.min(6, num(cfg.subOutline) || 1)) * H / 540;
  ctx.save();
  ctx.font = (cfg.subBold ? 'bold ' : '') + Math.round(size) + 'px ' + (cfg.subFont || 'Microsoft YaHei') + ', sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
  ctx.lineWidth = Math.max(1, Math.round(ow));
  ctx.strokeStyle = '#' + (cfg.subOutlineColor || '000000').replace(/^#/, '');
  ctx.fillStyle = '#' + (cfg.subColor || 'FFFFFF').replace(/^#/, '');
  var chars = Array.from(String(text || '')), maxPer = Math.max(8, Math.floor((W - 40) / size));
  var lines = [];
  for(var i = 0; i < chars.length; i += maxPer) lines.push(chars.slice(i, i + maxPer).join(''));
  if(lines.length > 2) lines = [lines.slice(0, 2).join('')];
  var y = H - margin - (lines.length - 1) * (size + 4);
  lines.forEach(function(ln, k){
    ctx.strokeText(ln, W / 2, y + k * (size + 4));
    ctx.fillText(ln, W / 2, y + k * (size + 4));
  });
  if(cfg.subBg){
    var wmax = 0;
    lines.forEach(function(ln){ wmax = Math.max(wmax, ctx.measureText(ln).width); });
    ctx.fillStyle = 'rgba(0,0,0,.45)';
    ctx.fillRect(W / 2 - wmax / 2 - 10, y - (lines.length - 1) * (size + 4) - size - 4, wmax + 20, lines.length * (size + 4) + 8);
  }
  ctx.restore();
}
/* v2.93：本地媒体代理——Agnes 视频直链不带 CORS 头，<video> 能播但 canvas 读不了像素，
 * 经本机代理 /media?url= 转发并补 Access-Control-Allow-Origin 后即可在浏览器内烧录字幕。
 * 默认 127.0.0.1:8787；若 cfg.agnesBase 指向别的本地代理端口则自动跟随；线上页 / 非本地配置不变。 */
function svMediaProxyBase(){
  var b = String((typeof cfg !== 'undefined' && cfg.agnesBase) || '').trim();
  if(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(b)){
    return b.replace(/\/v1.*$/i,'').replace(/\/+$/,'');
  }
  return 'http://127.0.0.1:8787';
}
function svProxyMediaUrl(u){
  var s = String(u || '').trim();
  if(!/^https?:\/\//i.test(s) || s.indexOf('/media?url=') >= 0) return s;
  if(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/media(\?|$)/i.test(s)) return s;
  return svMediaProxyBase() + '/media?url=' + encodeURIComponent(s);
}
function svMediaProxyAlive(){
  if(typeof fetch !== 'function') return Promise.resolve(false);
  return fetch(svMediaProxyBase() + '/health', { method:'GET' })
    .then(function(r){ return !!r && r.ok; }).catch(function(){ return false; });
}
/* 探测视频源是否允许 canvas 读取（CORS）：不允许则不能烧字幕进画面 */
function svProbeCors(url){
  return new Promise(function(res){
    try{
      var v = document.createElement('video'); v.crossOrigin = 'anonymous'; v.muted = true; v.preload = 'auto';
      var done = false;
      function fin(ok){ if(done) return; done = true; res(ok); }
      v.onloadeddata = function(){
        try{
          var c = document.createElement('canvas'); c.width = 2; c.height = 2;
          var x = c.getContext('2d'); x.drawImage(v, 0, 0, 2, 2); x.getImageData(0, 0, 1, 1); fin(true);
        }catch(e){ fin(false); }
      };
      v.onerror = function(){ fin(false); };
      setTimeout(function(){ fin(false); }, 20000);
      v.src = svProxyMediaUrl(url); v.load();
    }catch(e){ res(false); }
  });
}
/* ⑥ 导出 MP4：canvas 合成（画面 + 字幕）+ 整轨音频 → MediaRecorder */
function svExportMp4(){
  var w = state.shortvid;
  if(!w || !w.shots.length){ toast('请先自动拆镜'); return Promise.resolve(false); }
  if(w._exporting){ toast('正在导出，请稍候…'); return Promise.resolve(false); }
  var tl = svTimeline();
  var withVideo = tl.filter(function(x){ return x.vidURL; });
  if(!withVideo.length && !w.demo){
    askConfirm('还没有任何已生成的视频片段。\n\n可以先「预览成片」看字幕与配音效果，或导出 SRT + 视频清单交给剪映。\n要继续导出字幕包吗？', '导出字幕包')
      .then(function(ok){ if(ok) svExportPackage(); });
    return Promise.resolve(false);
  }
  var mode = svCurSubMode();
  w._exporting = true;
  w.status = '正在检测视频画面是否可合成…'; renderShortVideo();
  var probe = withVideo.length ? svProbeCors(withVideo[0].vidURL) : Promise.resolve(true);
  return probe.then(function(corsOK){
    if(!corsOK){
      w._exporting = false;
      return svMediaProxyAlive().then(function(alive){
        if(!alive){
          w.status = '本地媒体代理未启动：请在项目目录运行 node agnes-proxy.js，启动后重试 ⑥ 导出 MP4';
          renderShortVideo();
          toast('本地媒体代理未启动，请先运行 node agnes-proxy.js，再重试 ⑥ 导出 MP4');
          return false;
        }
        w.status = '视频源不允许浏览器读取画面（CORS），无法在浏览器内烧录字幕；已改为导出字幕包，请用剪映合成';
        renderShortVideo();
        toast('视频源不允许浏览器合成（CORS），已改为导出字幕包 + 剪映方案');
        svExportPackage();
        return false;
      });
    }
    return svBuildTrack().then(function(track){
      var canvas = document.createElement('canvas');
      canvas.width = 720; canvas.height = 1280;
      var ctx = canvas.getContext('2d');
      var fps = 30, stream = canvas.captureStream ? canvas.captureStream(fps) : null;
      if(!stream || !window.MediaRecorder) throw new Error('当前浏览器不支持 canvas 录制（MediaRecorder），请改用字幕包 + 剪映');
      var actx = audioCtx();
      var dest = actx ? actx.createMediaStreamDestination() : null;
      var tracks = stream.getVideoTracks().slice();
      if(dest && track) tracks = tracks.concat(dest.stream.getAudioTracks());
      var mixed = new MediaStream(tracks);
      var mimes = ['video/mp4;codecs=avc1,mp4a.40.2','video/mp4','video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus','video/webm'];
      var mime = mimes.filter(function(m){ try{ return MediaRecorder.isTypeSupported(m); }catch(e){ return false; } })[0] || '';
      var rec = new MediaRecorder(mixed, mime ? { mimeType:mime, videoBitsPerSecond:4000000 } : undefined);
      var chunks = [];
      rec.ondataavailable = function(e){ if(e.data && e.data.size) chunks.push(e.data); };
      var doneP = new Promise(function(resolve, reject){
        rec.onstop = function(){ resolve(new Blob(chunks, { type:mime || 'video/webm' })); };
        rec.onerror = function(e){ reject(e && e.error ? e.error : new Error('录制失败')); };
      });
      var src = null;
      if(dest && track){
        src = actx.createBufferSource(); src.buffer = track; src.connect(dest);
        if(actx.state === 'suspended' && actx.resume) actx.resume();
      }
      w.status = '正在合成成片（约 ' + Math.round(tl[tl.length - 1].t1) + ' 秒，实时录制中）…'; renderShortVideo();
      rec.start();
      if(src) src.start();

      function playSeg(k){
        if(k >= tl.length){
          setTimeout(function(){ try{ rec.stop(); }catch(e){} }, 200);
          return;
        }
        var seg = tl[k], shot = seg.s;
        return new Promise(function(resolve){
          var video = document.createElement('video');
          video.crossOrigin = 'anonymous'; video.muted = true; video.playsInline = true;
          video.preload = 'auto';
          var started = false;
          var t0 = performance.now(), wallDur = seg.dur * 1000;
          function frame(){
            var e = (performance.now() - t0) / 1000;
            try{ ctx.drawImage(video, 0, 0, 720, 1280); }
            catch(err){ ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 720, 1280); }
            var txt = '';
            svCuesForShot(shot, mode).forEach(function(c){ if(e >= c.t0 && e < c.t1) txt = c.text; });
            if(txt) svDrawSubtitle(ctx, txt, 720, 1280);
            if(e * 1000 >= wallDur){ resolve(); return; }
            requestAnimationFrame(frame);
          }
          video.onloadeddata = function(){
            if(started) return; started = true;
            try{ video.play(); }catch(e){}
            t0 = performance.now(); requestAnimationFrame(frame);
          };
          video.onerror = function(){
            /* 视频加载失败：这一镜用占位画面 + 字幕，保证成片长度不塌 */
            var tick0 = performance.now();
            (function fb(){
              var e = (performance.now() - tick0) / 1000;
              ctx.fillStyle = '#0A0D15'; ctx.fillRect(0, 0, 720, 1280);
              var txt2 = '';
              svCuesForShot(shot, mode).forEach(function(c){ if(e >= c.t0 && e < c.t1) txt2 = c.text; });
              if(txt2) svDrawSubtitle(ctx, txt2, 720, 1280);
              if(e * 1000 >= wallDur){ resolve(); return; }
              requestAnimationFrame(fb);
            })();
          };
          video.src = seg.vidURL ? svProxyMediaUrl(seg.vidURL) : svDemoImage(seg.i, shot);
          video.load();
        }).then(function(){ return playSeg(k + 1); });
      }
      return playSeg(0).then(function(){ return doneP; }).then(function(blob){
        var ext = String(mime || '').indexOf('mp4') >= 0 ? 'mp4' : 'webm';
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a'); a.href = url;
        a.download = (w.title || '短文成片') + '.' + ext;
        document.body.appendChild(a); a.click();
        setTimeout(function(){ if(a.parentNode) a.parentNode.removeChild(a); URL.revokeObjectURL(url); }, 1200);
        w._exporting = false;
        w.status = '成片已导出（' + ext.toUpperCase() + '，字幕档：' + svSubModeName(mode) + '）';
        renderShortVideo();
        toast('成片已导出：' + a.download + (ext === 'webm' ? '（浏览器不支持 MP4 编码，已导出 webm）' : ''));
        return true;
      });
    }).catch(function(e){
      console.error(e);
      w._exporting = false;
      w.status = '导出失败：' + guessCorsMsg(e); renderShortVideo();
      toast('导出失败：' + guessCorsMsg(e) + '，可改用字幕包 + 剪映');
      return false;
    });
  }).catch(function(e){
    w._exporting = false; console.error(e); renderShortVideo();
    toast('导出失败：' + guessCorsMsg(e)); return false;
  });
}
/* 字幕包兜底：SRT + 视频清单 + FFmpeg 合成命令 */
function svExportPackage(){
  var w = state.shortvid;
  if(!w || !w.shots.length){ toast('请先自动拆镜'); return; }
  var srt = svBuildSrt();
  var lines = ['# 短文成片 · 合成清单', '作品：' + (w.title || '未命名'), '字幕档：' + svSubModeName(svCurSubMode()), ''];
  w.shots.forEach(function(s, i){
    lines.push('## 第 ' + (i + 1) + ' 镜（' + s.seconds + 's）');
    lines.push('旁白：' + s.narration);
    if(s.brief) lines.push('短字幕：' + s.brief);
    lines.push('视频：' + (s.vidURL || '（未生成）'));
    lines.push('');
  });
  download((w.title || '短文成片') + '_合成清单.txt', lines.join('\n'), 'text/plain;charset=utf-8');
  if(srt) download((w.title || '短文成片') + '.srt', '\ufeff' + srt, 'text/plain;charset=utf-8');
  toast('已导出合成清单与 SRT 字幕（可导入剪映，按镜头顺序对齐）');
}

/* -------- 浏览器内预览 -------- */
var SVP = null;
function svPreview(){
  var w = state.shortvid;
  if(!w || !w.shots.length){ toast('请先自动拆镜'); return; }
  var tl = svTimeline(), acc = tl.length ? tl[tl.length - 1].t1 : 0;
  SVP = { tl:tl, total:acc, playing:false, pausedAt:0, startWall:0, raf:null, mode:svCurSubMode(), shown:-1 };
  var stage = $('sv-stage');
  stage.style.display = 'block';
  if(stage.scrollIntoView){ try{ stage.scrollIntoView({ behavior:'smooth', block:'center' }); }catch(e){} }
  svSubStyle();
  svRenderPv(0, true);
  svUpdatePvUI(0);
}
function svSubStyle(){
  var stage = $('sv-stage'), h = stage ? (stage.clientHeight || 600) : 600;
  var el = $('svSub'); if(!el) return;
  var size = Math.max(8, Math.min(48, num(cfg.subSize) || 14));
  var margin = Math.max(0, num(cfg.subMargin) || 36);
  el.style.fontFamily = (cfg.subFont || 'Microsoft YaHei') + ', sans-serif';
  el.style.fontSize = Math.round(h * size / 540) + 'px';
  el.style.color = '#' + (cfg.subColor || 'FFFFFF').replace(/^#/, '');
  el.style.fontWeight = cfg.subBold ? 'bold' : 'normal';
  el.style.bottom = Math.round(h * margin / 540) + 'px';
  var ow = Math.max(0, Math.min(6, num(cfg.subOutline) || 1));
  el.style.webkitTextStroke = ow + 'px #' + (cfg.subOutlineColor || '000000').replace(/^#/, '');
  el.style.background = cfg.subBg ? 'rgba(0,0,0,.45)' : 'transparent';
  el.style.padding = cfg.subBg ? '2px 10px' : '0';
  el.style.borderRadius = cfg.subBg ? '6px' : '0';
}
function svCurAt(e){
  var tl = SVP.tl;
  for(var i = 0; i < tl.length; i++){ if(e < tl[i].t1) return tl[i]; }
  return tl[tl.length - 1];
}
function svRenderPv(e, force){
  if(!SVP) return;
  var seg = svCurAt(e || 0);
  if(!force && SVP.shown === seg.i) return;
  SVP.shown = seg.i;
  var vid = $('svVid'), img = $('svImg'), box = $('sv-stage');
  var shot = seg.s;
  if(seg.vidURL){
    vid.src = seg.vidURL; vid.style.display = 'block'; img.style.display = 'none';
    try{ vid.play(); }catch(err){}
  } else {
    vid.pause(); vid.removeAttribute('src'); vid.style.display = 'none';
    img.src = svDemoImage(seg.i, shot); img.style.display = 'block';
  }
  var cap = $('svCap'); if(cap) cap.textContent = '第 ' + (seg.i + 1) + ' 镜 · ' + Math.round(seg.dur) + 's';
  var bar = $('svBar'); if(bar) bar.style.width = (SVP.total ? (e / SVP.total * 100) : 0) + '%';
}
function svUpdatePvUI(e){
  var t = $('svTime'); if(t) t.textContent = pvFmt(e) + ' / ' + pvFmt(SVP.total);
  var sub = $('svSub'); if(!sub) return;
  var seg = svCurAt(e), local = Math.max(0, e - seg.t0), txt = '';
  svCuesForShot(seg.s, SVP.mode).forEach(function(c){ if(local >= c.t0 && local < c.t1) txt = c.text; });
  sub.textContent = txt;
}
function svPlay(){
  if(!SVP) return;
  if(SVP.playing){ SVP.pausedAt = SVP.elapsed || 0; SVP.playing = false; cancelAnimationFrame(SVP.raf); return; }
  SVP.playing = true; SVP.startWall = performance.now() - (SVP.pausedAt || 0) * 1000;
  (function tick(){
    if(!SVP || !SVP.playing) return;
    var e = (performance.now() - SVP.startWall) / 1000;
    if(e >= SVP.total){ SVP.playing = false; SVP.pausedAt = 0; svUpdatePvUI(SVP.total); return; }
    SVP.elapsed = e; svRenderPv(e); svUpdatePvUI(e);
    SVP.raf = requestAnimationFrame(tick);
  })();
}
function svStop(){ if(SVP){ SVP.playing = false; cancelAnimationFrame(SVP.raf); SVP = null; } }
function svSeek(v){
  if(!SVP) return;
  var e = num(v) / 100 * SVP.total;
  SVP.pausedAt = e; SVP.elapsed = e;
  if(SVP.playing){ SVP.startWall = performance.now() - e * 1000; }
  svRenderPv(e, true); svUpdatePvUI(e);
}

/* -------- UI 骨架 -------- */
function buildShortVideoShell(){
  var nOpts = '<option value="0">自动（AI 决定）</option>', sOpts = '<option value="0">自动（AI 决定）</option>';
  for(var _ni = 2; _ni <= 24; _ni++) nOpts += '<option value="' + _ni + '">' + _ni + ' 镜</option>';
  for(var _si = 5; _si <= 12; _si++) sOpts += '<option value="' + _si + '">' + _si + ' 秒</option>';
  var root = document.createElement('div');
  root.className = 'sv-wrap';
  root.innerHTML =
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin:0 0 10px;flex-wrap:wrap;min-width:0">'
    + '  <span style="font-size:20px">📱 短文成片工作台</span>'
    + '  <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0;max-width:100%">'
    + '    <label style="display:flex;align-items:center;font-size:13px;color:var(--tx2);min-width:0;max-width:100%">编辑作品：<select id="sv-work-select" style="flex:0 1 auto;min-width:0;max-width:100%;box-sizing:border-box;padding:6px;border-radius:6px;border:1px solid var(--line);background:var(--field);color:var(--tx)"></select></label>'
    + '    <button id="sv-work-new" class="sv-btn" style="padding:6px 10px">＋ 新建</button>'
    + '    <button id="sv-work-del" class="sv-btn" style="padding:6px 10px">🗑 删除</button>'
    + '  </div>'
    + '</div>'
    + '<div style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-start">'
    + '  <div style="flex:2 1 420px;min-width:280px">'
    + '    <label style="display:block;font-size:13px;color:var(--tx2)">短文内容（粘贴原文 → 可选 AI 改编 → 自动拆镜）</label>'
    + '    <textarea id="sv-text" rows="7" placeholder="例如：清晨，一座刚刚苏醒的城市……" style="width:100%;box-sizing:border-box;padding:8px;border-radius:8px;border:1px solid var(--line);background:var(--field);color:var(--tx)"></textarea>'
    + '    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0">'
    + '      <button id="sv-adapt" class="sv-btn" style="padding:5px 10px">⓪ AI 理解并改编为口播稿</button>'
    + '      <span id="sv-adapt-tip" style="font-size:11px;color:var(--tx3)"></span>'
    + '    </div>'
    + '    <label style="display:block;font-size:12px;color:var(--tx2);margin-bottom:3px">口播稿（AI 改编结果，可直接修改；拆镜基于此稿）</label>'
    + '    <textarea id="sv-adapted" rows="5" placeholder="点上方「AI 理解并改编」生成口播稿；也可自己写。留空则拆镜直接用原文。" style="width:100%;box-sizing:border-box;padding:8px;border-radius:8px;border:1px solid var(--line);background:var(--field);color:var(--tx);font-size:12px"></textarea>'
    + '  </div>'
    + '  <div style="flex:1 1 280px;min-width:240px;display:grid;grid-template-columns:1fr 1fr;gap:8px;align-content:start">'
    + '    <label style="font-size:13px;color:var(--tx2)">镜头数<select id="sv-n" style="width:100%;padding:6px;border-radius:6px;border:1px solid var(--line);background:var(--field);color:var(--tx)">' + nOpts + '</select></label>'
    + '    <label style="font-size:13px;color:var(--tx2)">每镜秒数<select id="sv-sec" style="width:100%;padding:6px;border-radius:6px;border:1px solid var(--line);background:var(--field);color:var(--tx)">' + sOpts + '</select></label>'
    + '    <label style="font-size:13px;color:var(--tx2)">画面比例<select id="sv-ratio" style="width:100%;padding:6px;border-radius:6px;border:1px solid var(--line);background:var(--field);color:var(--tx)"><option value="9:16" selected>9:16 竖屏（头条 / 小红书）</option><option value="3:4">3:4 竖版</option><option value="1:1">1:1 方图</option><option value="16:9">16:9 横版</option></select></label>'
    + '    <label style="font-size:13px;color:var(--tx2)">字幕档<select id="sv-submode" style="width:100%;padding:6px;border-radius:6px;border:1px solid var(--line);background:var(--field);color:var(--tx)"><option value="full">完整逐句（配合同步）</option><option value="brief">精简短句（爆款字幕）</option><option value="none">无字幕</option></select></label>'
    + '    <label style="grid-column:1 / -1;font-size:13px;color:var(--tx2)">讲述风格<select id="sv-style" style="width:100%;padding:6px;border-radius:6px;border:1px solid var(--line);background:var(--field);color:var(--tx)"><option>自然讲述</option><option>沉稳大气</option><option>轻快活泼</option><option>情感治愈</option><option>悬念紧张</option></select></label>'
    + '    <label style="grid-column:1 / -1;font-size:13px;color:var(--tx2)">画面风格<select id="sv-artstyle" style="width:100%;padding:6px;border-radius:6px;border:1px solid var(--line);background:var(--field);color:var(--tx)"><option>写实电影感</option><option>童话水彩绘本</option><option>国风插画</option><option>日系动漫</option><option>3D 卡通</option></select></label>'
    + '  </div>'
    + '</div>'
    + '<div id="sv-gate" style="margin-top:10px;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--bg2)">'
    + '  <div style="font-size:13px;color:var(--tx2);margin-bottom:6px">② 角色定妆照（锁定人物形象，插画与视频的前置）</div>'
    + '  <div id="sv-chars" style="display:flex;flex-wrap:wrap;gap:10px"></div>'
    + '</div>'
    + '<div style="display:flex;flex-wrap:wrap;gap:8px;margin:12px 0">'
    + '  <button id="sv-adapt2" class="sv-btn">⓪ AI 改编</button>'
    + '  <button id="sv-split" class="sv-btn sv-btn-primary">① 自动拆镜</button>'
    + '  <button id="sv-charref" class="sv-btn">② 生成角色定妆照</button>'
    + '  <button id="sv-imgs" class="sv-btn">③ 生成每镜插画</button>'
    + '  <button id="sv-audio" class="sv-btn">④ 生成配音与字幕</button>'
    + '  <button id="sv-video" class="sv-btn">⑤ 生成短视频</button>'
    + '  <button id="sv-export" class="sv-btn">⑥ 导出 MP4</button>'
    + '  <button id="sv-preview" class="sv-btn">▶ 预览成片</button>'
    + '  <button id="sv-export-pkg" class="sv-btn">⬇ 字幕包(剪映)</button>'
    + '  <button id="sv-export-srt" class="sv-btn">⬇ 仅导出 SRT</button>'
    + '</div>'
    + '<div id="sv-status" style="font-size:13px;color:var(--info);min-height:18px;margin-bottom:6px"></div>'
    + '<div id="sv-stage" style="display:none;margin:8px 0;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--bg2)">'
    + '  <div style="max-width:360px;margin:0 auto;position:relative;border-radius:10px;overflow:hidden;background:#0A0D15">'
    + '    <video id="svVid" style="width:100%;display:none" playsinline></video>'
    + '    <img id="svImg" style="width:100%;display:none" alt="画面">'
    + '    <div id="svSub" style="position:absolute;left:8px;right:8px;text-align:center"></div>'
    + '  </div>'
    + '  <div id="svCap" style="font-size:12px;color:var(--tx2);text-align:center;margin:6px 0"></div>'
    + '  <div style="height:6px;border-radius:4px;background:var(--line);overflow:hidden"><div id="svBar" style="height:100%;width:0;background:var(--main)"></div></div>'
    + '  <div id="svTime" style="font-size:12px;color:var(--tx3);text-align:center;margin:4px 0"></div>'
    + '  <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">'
    + '    <button id="sv-play" class="sv-btn">▶ 播放 / 暂停</button>'
    + '    <button id="sv-stop" class="sv-btn">⏸ 停止</button>'
    + '    <input id="sv-seek" type="range" min="0" max="100" value="0" style="max-width:220px">'
    + '  </div>'
    + '</div>'
    + '<div id="sv-shots" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px;margin-top:10px"></div>';
  var box = $('v-shortvideo'); box.innerHTML = ''; box.appendChild(root);
  /* v2.79: 输入控件实时同步到 state——粘贴/改动即生效，避免"填了却读不到" */
  ['sv-text','sv-adapted','sv-style','sv-ratio','sv-submode','sv-artstyle','sv-n','sv-sec'].forEach(function(id){
    var el = $(id); if(!el) return;
    el.addEventListener('input', syncSvOpts);
    el.addEventListener('change', syncSvOpts);
  });
  $('sv-adapt').onclick = function(){ svAdaptContent(); };
  if($('sv-adapt2')) $('sv-adapt2').onclick = function(){ svAdaptContent(); };
  $('sv-split').onclick = function(){ svSplitShots(false); };
  $('sv-charref').onclick = function(){ svGenCharRefs(); };
  $('sv-imgs').onclick = svGenShotsImages;
  $('sv-audio').onclick = svGenAudioAll;
  $('sv-video').onclick = genSvVideos;
  $('sv-export').onclick = svExportMp4;
  $('sv-export-pkg').onclick = svExportPackage;
  $('sv-export-srt').onclick = function(){
    var s = svBuildSrt(); if(!s){ toast('当前字幕档没有可导出的字幕'); return; }
    download((state.shortvid.title || '短文成片') + '.srt', '\ufeff' + s, 'text/plain;charset=utf-8');
    toast('SRT 字幕已导出');
  };
  $('sv-preview').onclick = svPreview;
  $('sv-play').onclick = svPlay;
  $('sv-stop').onclick = svStop;
  $('sv-seek').oninput = function(){ svSeek(this.value); };
  $('sv-work-select').onchange = function(){ selectSvWork(this.value); };
  $('sv-work-new').onclick = newSvWork;
  $('sv-work-del').onclick = delSvWork;
  if(!box._styled){
    var st = document.createElement('style');
    st.textContent = '.sv-btn{padding:7px 12px;border-radius:8px;border:1px solid var(--main-line);background:var(--main-soft);color:var(--main);cursor:pointer;font-size:13px;transition:background .15s var(--ease)}'
      + '.sv-btn:hover{background:var(--hover)}.sv-btn:disabled{opacity:.45;cursor:not-allowed}'
      + '.sv-btn-primary{background:var(--main);color:var(--btn-tx);border-color:var(--main);font-weight:600}'
      + '.sv-card{background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden;display:flex;flex-direction:column}'
      + '.sv-card .hd{font-size:12px;color:var(--info);padding:8px;line-height:1.5}'
      + '.sv-card .bd{font-size:12px;color:var(--tx);padding:0 8px 6px;line-height:1.55}'
      + '.sv-card .mt{font-size:12px;color:var(--tx2);padding:0 8px 6px;line-height:1.5}'
      + '.sv-card .cue{font-size:11px;color:var(--tx3);padding:0 8px 6px;line-height:1.5}'
      + '.sv-card button{margin:0 8px 8px;padding:5px 8px;border-radius:6px;border:1px solid var(--main-line);background:var(--main-soft);color:var(--main);cursor:pointer;font-size:12px}'
      + '@keyframes svGateFlash{0%,100%{box-shadow:0 0 0 0 transparent}25%{box-shadow:0 0 0 4px var(--warn-line)}}'
      + '.sv-gate-flash{animation:svGateFlash .9s ease-in-out 2}'
      + '.sv-char-chip{display:flex;flex-direction:column;gap:4px;width:164px;padding:6px;border:1px solid var(--line);border-radius:8px;background:var(--card)}'
      + '.sv-char-chip img{width:100%;height:92px;object-fit:cover;border-radius:6px;background:#0A0D15}'
      + '.sv-char-chip .nm-input{width:100%;padding:4px 6px;border:1px solid var(--line);border-radius:6px;background:var(--field);color:var(--tx);font-size:12px;text-align:center}'
      + '.sv-char-chip .desc-input{width:100%;height:56px;resize:vertical;padding:4px 6px;border:1px solid var(--line);border-radius:6px;background:var(--field);color:var(--tx2);font-size:11px;line-height:1.4}'
      + '.sv-char-chip button{margin:0;padding:4px 6px;border:1px solid var(--main-line);border-radius:6px;background:var(--main-soft);color:var(--main);cursor:pointer;font-size:11px}'
      + '.sv-char-tip{width:100%;font-size:12px;color:var(--info);margin-bottom:2px}';
    document.head.appendChild(st); box._styled = true;
  }
  populateSvInputs(state.shortvid || {});
}
function renderShortVideo(){
  var box = $('v-shortvideo'); if(!box) return;
  initShortVideoState();
  if(!box.querySelector('.sv-wrap')) buildShortVideoShell();
  var w = state.shortvid;
  syncSvWorkSelect();
  var st = $('sv-status'); if(st) st.textContent = (w.title ? '《' + w.title + '》 ' : '') + (w.status || '');
  /* v2.82：改编稿状态提示——原文改了会失效，避免用旧稿拆新文案 */
  var at = $('sv-adapt-tip');
  if(at){
    var ok = svAdaptOk(w);
    at.textContent = ok ? '✓ 口播稿有效，拆镜将基于此稿'
      : (String(w.adapted || '').trim() ? '原文已修改，口播稿已失效，请重新改编' : '可选：不改编也能直接拆镜（用原文）');
    at.style.color = ok ? 'var(--info)' : 'var(--tx3)';
  }
  /* v2.80：② 角色定妆照展示 + 单角色重画 */
  var charsBox = $('sv-chars');
  if(charsBox){
    charsBox.innerHTML = '';
    var cs0 = svChars(w), readyN = 0;
    cs0.forEach(function(c){ if(c.refURL) readyN++; });
    var tip = document.createElement('div'); tip.className = 'sv-char-tip';
    tip.textContent = '🎭 角色由 AI 根据短文自动识别（' + cs0.length + '/4）· 名字与外观描述可直接修改'
      + (readyN ? ' · ✓ ' + readyN + '/' + cs0.length + ' 已生成定妆照' : ' · ② 定妆照为插画与视频前置');
    charsBox.appendChild(tip);
    cs0.forEach(function(c, ci){
      var chip = document.createElement('div'); chip.className = 'sv-char-chip';
      var im = document.createElement('img');
      if(c.refURL){ im.src = c.refURL; im.alt = svCharName(c, ci); }
      else { im.src = svDemoSvg('待生成'); im.style.opacity = '.4'; }
      chip.appendChild(im);
      var nm = document.createElement('input'); nm.className = 'nm-input';
      nm.value = String(c.name || ''); nm.placeholder = '角色名';
      nm.title = '角色名（AI 生成，可修改，改后需重画定妆照）';
      nm.onchange = function(){ c.name = this.value; saveSvWork(w); toast('角色名已更新，重画定妆照后生效'); };
      chip.appendChild(nm);
      var ds = document.createElement('textarea'); ds.className = 'desc-input';
      ds.value = String(c.desc || ''); ds.placeholder = '外观描述（AI 生成，可修改）';
      ds.title = '生图前的外观描述（AI 生成，可修改，改后需重画定妆照）';
      ds.onchange = function(){ c.desc = this.value; saveSvWork(w); toast('外观描述已更新，重画定妆照后生效'); };
      chip.appendChild(ds);
      var rb = document.createElement('button'); rb.textContent = c.refURL ? '↻ 重画' : '＋ 生成定妆照';
      rb.disabled = !!w._charRefRunning;
      rb.onclick = function(){ svGenCharRefs(ci); };
      chip.appendChild(rb);
      if(c.refErr){ var er = document.createElement('div'); er.className = 'cue'; er.style.color = 'var(--err-tx)'; er.textContent = '失败：' + c.refErr; chip.appendChild(er); }
      if(cs0.length > 1){
        var db = document.createElement('button'); db.textContent = '✕ 删除'; db.style.color = 'var(--err-tx)';
        db.onclick = function(){ if(!confirm('删除角色「' + svCharName(c, ci) + '」？其定妆照将作废。')) return; w.chars.splice(ci, 1); saveSvWork(w); renderShortVideo(); toast('已删除角色'); };
        chip.appendChild(db);
      }
      charsBox.appendChild(chip);
    });
    var addb = document.createElement('button'); addb.textContent = '＋ 加角色（' + cs0.length + '/4）';
    addb.onclick = function(){ if(svChars(w).length >= 4){ toast('最多 4 个角色'); return; } var nc = newSvChar('主角' + (svChars(w).length + 1)); nc.desc = '新增角色，请在此填写外观描述（物种/年龄/性别/体型/发型发色/五官/服装配色/标志特征）'; w.chars.push(nc); saveSvWork(w); renderShortVideo(); toast('已添加角色，请填写外观描述'); };
    charsBox.appendChild(addb);
  }
  var grid = $('sv-shots');
  if(grid && !w._moviePlaying){
    grid.innerHTML = '';
    if(!w.shots.length){
      grid.innerHTML = '<div style="font-size:12px;color:var(--tx2);padding:8px">尚未拆镜。粘贴短文后点「① 自动拆镜」，系统会按短文内容自动拆分镜头。</div>';
    }
    w.shots.forEach(function(s, i){
      var card = document.createElement('div'); card.className = 'sv-card';
      if(s.vstat === '失败' || s.audErr) card.style.borderColor = 'var(--err-line)';
      var hd = document.createElement('div'); hd.className = 'hd';
      hd.textContent = '第 ' + s.no + ' 镜 · ' + s.seconds + 's' + (s.audDur ? ' · 配音 ' + s.audDur.toFixed(1) + 's' : '') + (s.camera ? ' · ' + s.camera : '');
      var bd = document.createElement('div'); bd.className = 'bd'; bd.textContent = s.scene || s.prompt || '';
      var mt = document.createElement('div'); mt.className = 'mt'; mt.textContent = (s.narration ? '旁白：' + s.narration : '');
      var cue = document.createElement('div'); cue.className = 'cue';
      var cues = svCuesForShot(s, svCurSubMode());
      cue.textContent = '字幕：' + (cues.length ? cues.map(function(c){ return c.text; }).join(' / ') : '（无）');
      card.appendChild(hd); card.appendChild(bd); card.appendChild(mt); card.appendChild(cue);
      /* v2.80：③ 首帧插画（视频会用它作 keyframe） */
      if(s.imgURL){
        var im2 = document.createElement('img'); im2.src = s.imgURL; im2.alt = '第 ' + s.no + ' 镜插画';
        im2.style.cssText = 'width:100%;display:block;margin:0 8px 8px;border-radius:8px;background:#0A0D15'; card.appendChild(im2);
      } else if(s.imgErr){
        var ie = document.createElement('div'); ie.className = 'cue'; ie.style.color = 'var(--err-tx)';
        ie.textContent = '插画失败：' + s.imgErr; card.appendChild(ie);
      }
      if(s.vidURL){
        var vd = document.createElement('video'); vd.src = s.vidURL; vd.controls = true;
        vd.style.cssText = 'width:100%;display:block;margin:0 8px 8px;border-radius:8px'; card.appendChild(vd);
      } else if(s.vstat === '失败'){
        var er = document.createElement('div'); er.className = 'cue'; er.style.color = 'var(--err-tx)';
        er.textContent = '视频失败：' + (s.vidErr || '未知错误'); card.appendChild(er);
      } else if(s.vstat === '排队中' || s.vstat === '生成中'){
        var wip = document.createElement('div'); wip.className = 'cue'; wip.textContent = s.vstat + '…（可关页面，刷新后自动续）'; card.appendChild(wip);
      }
      if(s.audURL){ var a = document.createElement('audio'); a.controls = true; a.src = s.audURL; a.style.cssText = 'width:calc(100% - 16px);margin:0 8px 8px'; card.appendChild(a); }
      if(s.audErr){ var ae = document.createElement('div'); ae.className = 'cue'; ae.style.color = 'var(--err-tx)'; ae.textContent = '配音失败：' + s.audErr; card.appendChild(ae); }
      var ri = document.createElement('button'); ri.textContent = s._irun ? '…插画中' : (s.imgURL ? '↻ 重画插画' : '＋ 生成插画');
      ri.disabled = !!s._irun || !!w._genImgRunning;
      ri.onclick = function(){ regenSvImage(i); }; card.appendChild(ri);
      var rg = document.createElement('button'); rg.textContent = s._vrun ? '…生成中' : '↻ 重做此镜';
      rg.disabled = !!s._vrun || !!w._genVidRunning;
      rg.onclick = function(){ regenSvVideo(i); }; card.appendChild(rg);
      var ra = document.createElement('button'); ra.textContent = s._arun ? '…配音中' : (s.audURL ? '🔊 重生成配音' : '🔊 生成配音');
      ra.disabled = !!s._arun || !!w._genAudRunning;
      ra.onclick = function(){ regenSvAudio(i); }; card.appendChild(ra);
      /* 单镜文字编辑：改旁白后字幕 / 配音需重做 */
      var ed = document.createElement('button'); ed.textContent = '✎ 改旁白';
      ed.onclick = function(){
        askInput('修改第 ' + (i + 1) + ' 镜旁白。保存后需重新生成该镜配音以对齐字幕。', s.narration, '保存', true)
          .then(function(v){ if(v === null || state.shortvidId !== w.id) return; s.narration = v; saveSvWork(w); renderShortVideo(); toast('旁白已修改，请重新生成该镜配音'); });
      };
      card.appendChild(ed);
      grid.appendChild(card);
    });
  }
  /* v2.82：改编稿回填——改编/拆镜后同步 DOM，避免 syncSvOpts 读空框覆盖 state.adapted */
  var ad = $('sv-adapted');
  if(ad && document.activeElement !== ad) ad.value = w.adapted || '';
  var sm = $('sv-submode');
  if(sm && document.activeElement !== sm) sm.value = svCurSubMode();
  var as = $('sv-artstyle');
  if(as && document.activeElement !== as) as.value = w.artStyle || '写实电影感';
  var gn = $('sv-n'), gs = $('sv-sec');
  if(gn && document.activeElement !== gn) gn.value = String(svShotNOf(w));
  if(gs){
    var mxSec = svMaxSecOf();
    for(var _q = 0; _q < gs.options.length; _q++){
      var _ov = num(gs.options[_q].value);
      gs.options[_q].disabled = _ov > 0 && _ov > mxSec;
    }
    if(document.activeElement !== gs) gs.value = String(svSecOf(w));
  }
  var bA = $('sv-audio'), bV = $('sv-video'), bE = $('sv-export');
  var bC = $('sv-charref'), bI = $('sv-imgs');
  var bAd = $('sv-adapt'), bAd2 = $('sv-adapt2');
  if(bAd) bAd.disabled = !!w._adapting || !!w._splitting;
  if(bAd2) bAd2.disabled = !!w._adapting || !!w._splitting;
  if(bC) bC.disabled = !!w._charRefRunning || !!w._splitting;
  if(bI) bI.disabled = !!w._genImgRunning || !!w._charRefRunning || !!w._splitting;
  if(bA) bA.disabled = !!w._genAudRunning;
  if(bV) bV.disabled = !!w._genVidRunning || !!w._splitting;
  if(bE) bE.disabled = !!w._exporting;
  saveShortVideo();
}
initShortVideoState();
