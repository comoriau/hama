/* ============================================================
   gate.js — 회원제 연결 부분
   - 로그인 / 회원가입(아이디+비밀번호) / 승인 대기 화면
   - 홈 코드가 쓰던 저장소(claude.use("db"|"user"|"assets"|"downloads"))를 Supabase로 바꿔서 제공
   - 방명록, 회원 관리(수락/거절), 예전 데이터 가져오기
   ============================================================ */
(function(){
  "use strict";
  var CFG = window.HOME_CONFIG || {};
  var sb = window.supabase.createClient(CFG.url, CFG.key, { auth:{ persistSession:true, autoRefreshToken:true, detectSessionInUrl:false } });
  window.__sb = sb;

  var TTL = 60 * 60 * 24 * 7;            // 사진 주소 유효기간: 7일
  var ID_RE = /^[a-z0-9_]{3,20}$/;
  var me = null, profile = null;
  var urls = {};                          // 사진 id -> 서명된 주소

  /* ---------- small helpers ---------- */
  function $(id){ return document.getElementById(id); }
  function el(tag, cls, text){ var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function add(p){ for (var i = 1; i < arguments.length; i++) if (arguments[i]) p.appendChild(arguments[i]); return p; }
  function clone(x){ return x == null ? x : JSON.parse(JSON.stringify(x)); }
  function rid(n){ var a = new Uint8Array(n); crypto.getRandomValues(a); return Array.prototype.map.call(a, function(b){ return ("0" + b.toString(16)).slice(-2); }).join(""); }
  function emailOf(id){ return id + "@" + (CFG.idDomain || "members.example.com"); }
  function ymd(t){ var d = new Date(t); return d.getFullYear() + "." + String(d.getMonth()+1).padStart(2,"0") + "." + String(d.getDate()).padStart(2,"0"); }
  function toast(msg){
    var t = el("div", "gt-toast", msg); document.body.appendChild(t);
    requestAnimationFrame(function(){ t.classList.add("on"); });
    setTimeout(function(){ t.classList.remove("on"); setTimeout(function(){ t.remove(); }, 300); }, 2600);
  }
  function mapErr(e){
    var msg = (e && (e.message || e.error_description)) || "error";
    var x = new Error(msg);
    var c = e && e.code;
    x.code = (c === "42501" || /row-level security|권한|permission/i.test(msg)) ? "invalid_argument" : "unavailable";
    return x;
  }

  /* ---------- 사진 주소 ---------- */
  window.__blob = function(id){
    if (urls[id]) return urls[id];
    lazySign(id);
    return "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
  };
  var signQ = {}, signT = null;
  function lazySign(id){
    if (!entered || !id || signQ[id] || /^local/.test(id)) return; signQ[id] = 1;
    clearTimeout(signT); signT = setTimeout(function(){
      var ids = Object.keys(signQ).filter(function(k){ return signQ[k] === 1; }); ids.forEach(function(k){ signQ[k] = 2; });
      if (!ids.length) return;
      sb.storage.from("assets").createSignedUrls(ids, TTL).then(function(r){
        var got = 0; (r.data || []).forEach(function(x){ if (x.signedUrl){ urls[x.path] = x.signedUrl; got++; } });
        if (got) toast("새 사진이 있어요. 새로고침하면 보여요");
      });
    }, 300);
  }
  function preloadUrls(){
    var names = [];
    function page(off){
      return sb.storage.from("assets").list("", { limit:1000, offset:off, sortBy:{ column:"name", order:"asc" } }).then(function(r){
        if (r.error) throw r.error;
        var got = (r.data || []).filter(function(o){ return o.id; }).map(function(o){ return o.name; });
        names = names.concat(got);
        if ((r.data || []).length === 1000) return page(off + 1000);
      });
    }
    return page(0).then(function(){
      var jobs = [];
      for (var i = 0; i < names.length; i += 500){
        jobs.push(sb.storage.from("assets").createSignedUrls(names.slice(i, i + 500), TTL).then(function(r){
          (r.data || []).forEach(function(x){ if (x.signedUrl) urls[x.path] = x.signedUrl; });
        }));
      }
      return Promise.all(jobs);
    }).catch(function(e){ console.warn("사진 목록을 못 불러옴", e); });
  }

  /* ============================================================
     db: 홈 코드가 쓰던 문서 저장소를 Supabase 'docs' 표로
     ============================================================ */
  var cache = {}, loadedCols = {}, loadingCols = {}, colSubs = {}, docSubs = {}, dirtyPaths = {}, flushT = null;
  function parentOf(p){ return p.slice(0, p.lastIndexOf("/")); }
  function idOf(p){ return p.slice(p.lastIndexOf("/") + 1); }
  var META = { fromCache:false, hasPendingWrites:false };
  function docSnap(p){
    var d = cache[p];
    return { id:idOf(p), ref:docRef(p), exists:d !== undefined, metadata:META, data:function(){ return d === undefined ? undefined : clone(d); } };
  }
  function colSnap(c){
    var docs = Object.keys(cache).filter(function(p){ return parentOf(p) === c; }).map(docSnap);
    return { docs:docs, size:docs.length, empty:!docs.length, metadata:META, forEach:function(f){ docs.forEach(f); } };
  }
  function touch(p){ dirtyPaths[p] = 1; clearTimeout(flushT); flushT = setTimeout(flush, 20); }
  var changeHooks = [];
  function flush(){
    var ps = Object.keys(dirtyPaths); dirtyPaths = {};
    changeHooks.forEach(function(h){ try{ h(ps); }catch(e){} });
    var cols = {};
    ps.forEach(function(p){ (docSubs[p] || []).forEach(function(s){ try{ s.cb(docSnap(p)); }catch(e){ console.error(e); } }); cols[parentOf(p)] = 1; });
    Object.keys(cols).forEach(function(c){ if (!loadedCols[c]) return; (colSubs[c] || []).forEach(function(s){ try{ s.cb(colSnap(c)); }catch(e){ console.error(e); } }); });
  }
  /* a read that fails once (waking laptop, token refresh, a network blip) is tried again before the page is told */
  function retry(job){
    var waits = [400, 1200, 3000];
    function attempt(i){ return job().catch(function(e){ if (i >= waits.length) throw e; return new Promise(function(r){ setTimeout(r, waits[i]); }).then(function(){ return attempt(i + 1); }); }); }
    return attempt(0);
  }
  function loadCol(c){
    if (loadedCols[c]) return Promise.resolve();
    if (loadingCols[c]) return loadingCols[c];
    var rows = [];
    function page(from){
      return sb.from("docs").select("path,data").eq("coll", c).order("path").range(from, from + 999).then(function(r){
        if (r.error) throw r.error;
        rows = rows.concat(r.data || []);
        if ((r.data || []).length === 1000) return page(from + 1000);
      });
    }
    loadingCols[c] = retry(function(){ rows = []; return page(0); }).then(function(){
      rows.forEach(function(r){ cache[r.path] = r.data; });
      loadedCols[c] = true; delete loadingCols[c];
    }, function(e){ delete loadingCols[c]; throw e; });
    return loadingCols[c];
  }
  function loadDoc(p){ return retry(function(){ return loadDoc1(p); }); }
  function loadDoc1(p){
    return sb.from("docs").select("path,data").eq("path", p).maybeSingle().then(function(r){
      if (r.error) throw r.error;
      if (r.data) cache[p] = r.data.data; else delete cache[p];
    });
  }
  function write(p, data){
    var row = { data:data, coll:parentOf(p) };
    return sb.from("docs").update(row).eq("path", p).select("path").then(function(r){
      if (r.error) throw mapErr(r.error);
      if (r.data && r.data.length) return;
      return sb.from("docs").insert({ path:p, coll:parentOf(p), data:data }).then(function(r2){ if (r2.error) throw mapErr(r2.error); });
    }).then(function(){ cache[p] = data; touch(p); });
  }
  function docRef(p){
    return {
      id:idOf(p), path:p,
      set:function(data){ return write(p, clone(data) || {}); },
      update:function(patch){
        patch = clone(patch) || {};
        return sb.rpc("doc_merge", { p_path:p, p_patch:patch }).then(function(r){
          if (r.error) throw mapErr(r.error);
          cache[p] = r.data; touch(p);
        });
      },
      delete:function(){
        return sb.from("docs").delete().eq("path", p).then(function(r){
          if (r.error) throw mapErr(r.error);
          delete cache[p]; touch(p);
        });
      },
      get:function(){ return loadDoc(p).then(function(){ return docSnap(p); }); },
      onSnapshot:function(cb, onErr){
        var s = { cb:cb }; (docSubs[p] = docSubs[p] || []).push(s);
        var job = loadedCols[parentOf(p)] ? Promise.resolve() : loadDoc(p);
        job.then(function(){ if (s.cb) cb(docSnap(p)); }, function(e){ if (onErr) onErr(mapErr(e)); });
        return function(){ s.cb = null; docSubs[p] = (docSubs[p] || []).filter(function(x){ return x !== s; }); };
      }
    };
  }
  function colRef(c){
    return {
      id:idOf(c), path:c,
      doc:function(id){ return docRef(c + "/" + (id || rid(10))); },
      add:function(data){ var r = docRef(c + "/" + rid(10)); return r.set(data).then(function(){ return r; }); },
      get:function(){ return loadCol(c).then(function(){ return colSnap(c); }); },
      onSnapshot:function(cb, onErr){
        var s = { cb:cb }; (colSubs[c] = colSubs[c] || []).push(s);
        loadCol(c).then(function(){ if (s.cb) cb(colSnap(c)); }, function(e){ if (onErr) onErr(mapErr(e)); });
        return function(){ s.cb = null; colSubs[c] = (colSubs[c] || []).filter(function(x){ return x !== s; }); };
      }
    };
  }
  var dbNS = {
    doc:function(p){ return docRef(p); },
    collection:function(c){ return colRef(c); }
  };
  function startRealtime(){
    sb.channel("docs-live").on("postgres_changes", { event:"*", schema:"public", table:"docs" }, function(ev){
      if (ev.eventType === "DELETE"){ var op = ev.old && ev.old.path; if (op){ delete cache[op]; touch(op); } return; }
      var n = ev.new; if (!n || !n.path) return;
      cache[n.path] = n.data; touch(n.path);
    }).subscribe();
  }

  /* ---------- user / assets / downloads ---------- */
  var userNS = {
    id:function(){ return me ? me.id : null; },
    isOwner:function(){ return !!(profile && profile.is_admin); },
    canEdit:function(){ return !!(profile && profile.is_admin); }
  };
  var assetsNS = {
    upload:function(blob, opts){
      var id = rid(16), type = (opts && opts.type) || blob.type || "application/octet-stream";
      return sb.storage.from("assets").upload(id, blob, { contentType:type, cacheControl:"31536000", upsert:false }).then(function(r){
        if (r.error) throw mapErr(r.error);
        return sb.storage.from("assets").createSignedUrl(id, TTL);
      }).then(function(r){
        if (r.error) throw mapErr(r.error);
        urls[id] = r.data.signedUrl;
        return { id:id, url:r.data.signedUrl, contentType:type, size:blob.size };
      });
    },
    delete:function(id){
      return sb.storage.from("assets").remove([id]).then(function(r){ if (r.error) throw mapErr(r.error); delete urls[id]; });
    }
  };
  var downloadsNS = {
    save:function(o){
      return new Promise(function(res){
        var b = o.data instanceof Blob ? o.data : new Blob([o.data]);
        var u = URL.createObjectURL(b), a = el("a"); a.href = u; a.download = o.filename || "download";
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function(){ URL.revokeObjectURL(u); }, 4000);
        res({ status:"saved" });
      });
    }
  };

  /* the page asks for these; they arrive only once the visitor is let in */
  var openGate, gateOpen = new Promise(function(r){ openGate = r; });
  var NS = { db:dbNS, user:userNS, assets:assetsNS, downloads:downloadsNS };
  window.claude = { use:function(name){ return gateOpen.then(function(){ return NS[name] || null; }); } };

  /* ============================================================
     화면: 로그인 / 가입 / 대기
     ============================================================ */
  var css = [
    "#gate{position:fixed;inset:0;z-index:60;display:grid;place-items:center;padding:20px;visibility:visible!important;",
    "  background:#fff;font-family:var(--font,sans-serif);color:var(--ink,#1c1c1e)}",
    "#gate[hidden]{display:none!important}",
    ".gt-card{width:min(340px,100%);background:var(--panel,#fff);border:1px solid var(--line,#e4e4e6);border-radius:18px;padding:30px 26px 24px;",
    "  box-shadow:0 24px 50px -34px rgba(30,30,40,.45);display:flex;flex-direction:column;gap:12px}",
    /* first screen: a paper note stuck on a white page; a tap opens the login card */
    ".gt-note{--w:min(600px,88vw);--a:0deg;--s:0;position:relative;width:var(--w);padding:0;border:0;background:none;cursor:pointer;transform:rotate(-1.5deg);transition:opacity .28s ease;-webkit-tap-highlight-color:transparent}",
    /* the paper is the picture's left part plus thin strips, each hanging on the one before: a small turn on every strip bends the right side up */
    ".gt-pp{display:block;position:relative;perspective:calc(var(--w)*2.2);perspective-origin:35% -40%;filter:drop-shadow(0 1px 1px rgba(40,50,45,.16)) drop-shadow(0 10px 10px rgba(40,50,45,.14))}",
    ".gt-pp img{display:block;width:100%;height:auto;clip-path:inset(0 calc(100% - var(--from)) 0 0);-webkit-user-drag:none;-webkit-touch-callout:none;user-select:none}",
    ".gt-st{position:absolute;top:0;left:100%;height:100%;width:calc(var(--w)*var(--sw));transform-origin:0 50%;transform-style:preserve-3d;transform:rotateY(var(--a));transition:transform .5s cubic-bezier(.3,.7,.3,1);pointer-events:none}",
    ".gt-pp>.gt-st{left:var(--from)}",
    ".gt-st>i{position:absolute;inset:0 -1px 0 0;background:var(--pic) var(--x) 0/var(--w) 100% no-repeat;-webkit-mask:var(--pic) var(--x) 0/var(--w) 100% no-repeat;mask:var(--pic) var(--x) 0/var(--w) 100% no-repeat}",
    ".gt-st>i::after{content:'';position:absolute;inset:0;background:linear-gradient(90deg,rgba(38,58,48,var(--d)),rgba(38,58,48,var(--e)));opacity:var(--s);transition:opacity .5s ease}",
    /* what the lifted side leaves on the page */
    ".gt-sh{position:absolute;left:52%;right:1%;top:12%;bottom:-3%;background:linear-gradient(90deg,transparent,rgba(40,50,45,.34) 55%,rgba(40,50,45,.12));filter:blur(9px);opacity:0;transition:opacity .5s ease}",
    ".gt-note.wait{opacity:0}",
    "@media (hover:hover){.gt-note:hover{--a:-5deg;--s:1}.gt-note:hover .gt-sh{opacity:1}}",
    ".gt-note:focus-visible{outline:2px solid #9db5aa;outline-offset:8px}",
    ".gt-note.off{--a:-9deg;--s:1;opacity:0;transition-delay:.2s;pointer-events:none}.gt-note.off .gt-sh{opacity:1}",
    ".gt-card.in{animation:gtIn .3s ease both}@keyframes gtIn{from{opacity:0;transform:translateY(10px)}}",
    "@media (prefers-reduced-motion:reduce){.gt-note,.gt-note *,.gt-note i::after,.gt-card.in{transition:none!important;animation:none!important}}",
    ".gt-sub{margin:0 0 10px;font-size:11.5px;color:var(--muted,#888);text-align:center;line-height:1.45;white-space:pre-line}",
    ".gt-pw{position:relative}",
    ".gt-pw .gt-in{padding-right:50px}",
    ".gt-send{position:absolute;right:6px;top:50%;transform:translateY(-50%);width:32px;height:32px;border:0;border-radius:50%;background:var(--panel,#fff);color:var(--muted,#888);display:grid;place-items:center;cursor:pointer;transition:background .15s,color .15s}",
    ".gt-send:hover,.gt-send:focus-visible{background:var(--ink,#222);color:var(--panel,#fff)}",
    ".gt-send svg{width:15px;height:15px;transform:rotate(45deg)}",
    ".gt-send:disabled{opacity:.5;cursor:default}",
    ".gt-foot{display:grid;grid-template-columns:1fr auto 1fr;align-items:center}",
    ".gt-foot .gt-back{width:auto;justify-self:start;padding:6px 2px;font-size:11px}",
    ".gt-send.gt-send-row{position:static;transform:none;width:38px;height:38px;background:var(--fill,#eee)}",
    ".gt-send.gt-send-row svg{width:16px;height:16px}",
    ".gt-in{width:100%;border:0;border-radius:10px;background:var(--fill,#f1f1f2);padding:11px 13px;font:inherit;font-size:14px;color:inherit;outline:0}",
    ".gt-in:focus{background:var(--shade,#ebebed)}",
    ".gt-in:-webkit-autofill,.gt-in:-webkit-autofill:focus{-webkit-box-shadow:0 0 0 40px var(--fill,#f1f1f2) inset;-webkit-text-fill-color:var(--ink,#222)}",
    ".gt-in:focus-visible{outline:none;border-radius:10px}",
    ".gt-btn{width:100%;padding:11px 0;border-radius:10px;border:1px solid var(--ink,#1c1c1e);background:var(--ink,#1c1c1e);color:var(--panel,#fff);font:inherit;font-size:13.5px;font-weight:500;cursor:pointer}",
    ".gt-btn.ghost{background:transparent;color:var(--muted,#777);border-color:transparent;font-size:12px;padding:6px 0}",
    ".gt-btn:disabled{opacity:.55;cursor:default}",
    ".gt-err{margin:0;font-size:12px;color:#b3261e;text-align:center;min-height:1em;white-space:pre-line}",
    ".gt-hint{margin:-4px 2px 0;font-size:10.5px;color:var(--muted,#999);line-height:1.5}",
    ".gt-toast{position:fixed;left:50%;bottom:28px;transform:translate(-50%,16px);opacity:0;z-index:210;background:var(--ink,#222);color:var(--panel,#fff);",
    "  font-size:12px;padding:9px 16px;border-radius:999px;transition:all .25s;pointer-events:none;max-width:calc(100% - 32px);text-align:center;font-family:var(--font,sans-serif)}",
    ".gt-toast.on{opacity:1;transform:translate(-50%,0)}",
    /* member bar */
    "#gtBar,.gt-toast{visibility:visible!important}",
    "#gtBar{position:fixed;top:16px;left:18px;z-index:6;display:flex;gap:16px;align-items:center;font-family:var(--font,sans-serif)}",
    "#gtBar button{background:none;border:0;padding:4px 0;font:inherit;font-size:10px;font-weight:500;letter-spacing:.04em;color:var(--muted,#888);opacity:.75;cursor:pointer;text-transform:uppercase}",
    "#gtBar button:hover{opacity:1;color:var(--ink,#222)}",
    "#gtBar .dot{display:inline-block;min-width:15px;height:15px;margin-left:5px;padding:0 4px;border-radius:999px;background:var(--ink,#222);color:var(--panel,#fff);font-size:9px;line-height:15px;text-align:center;vertical-align:1px}",
    "body:not([data-view=home]) #gtBar{display:none}",   /* logout, members and comments show only on the main page */
    /* phones: the members menu sits at the very bottom of the page instead of following the screen */
    "@media (max-width:820px){#gtBar{position:static;justify-content:center;gap:22px;padding:30px 16px calc(96px + env(safe-area-inset-bottom,0px))}}",
    /* modal content */
    ".gt-modal .modal-body{display:flex;flex-direction:column;gap:12px}",
    ".gt-list{display:flex;flex-direction:column;gap:2px}",
    ".gt-row{display:flex;gap:10px;align-items:flex-start;padding:11px 2px;border-bottom:1px dotted var(--line,#ddd)}",
    ".gt-row p{flex:1;min-width:0;margin:0;font-size:13px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere}",
    ".gt-row b{font-weight:600;margin-right:8px}",
    ".gt-row small{display:block;margin-top:3px;font-size:10px;color:var(--muted,#999)}",
    ".gt-x{flex:none;background:none;border:0;color:var(--muted,#999);font-size:15px;cursor:pointer;padding:0 4px}",
    ".gt-x:hover{color:var(--ink,#222)}",
    ".gt-empty{padding:26px 0;text-align:center;font-size:12px;color:var(--muted,#999)}",
    ".gt-form{display:flex;gap:8px;align-items:flex-end}",
    ".gt-form textarea{flex:1;min-height:44px;max-height:180px;resize:vertical;border:1px solid var(--line,#ddd);border-radius:12px;background:var(--panel,#fff);padding:10px 12px;font:inherit;font-size:13px;color:inherit;outline:0}",
    ".gt-form .gt-btn{width:auto;padding:10px 16px;flex:none}",
    ".gt-tabs{display:flex;gap:16px}",
    ".gt-tabs button{background:none;border:0;padding:4px 0;font:inherit;font-size:11px;font-weight:500;color:var(--muted,#888);cursor:pointer}",
    ".gt-tabs button[aria-selected=true]{color:var(--ink,#222);text-decoration:underline;text-underline-offset:4px}",
    ".gt-mem{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 2px;border-bottom:1px dotted var(--line,#ddd)}",
    ".gt-mem strong{flex:1;min-width:90px;font-size:13.5px;font-weight:500;overflow-wrap:anywhere}",
    ".gt-mnick{display:flex;align-items:center;gap:6px;margin-top:4px;font-size:12px;font-weight:400;line-height:1.4;color:var(--muted,#999)}",
    ".gt-mnick i{flex:none;width:9px;height:9px;border-radius:50%}",
    ".gt-mem small{font-size:10.5px;color:var(--muted,#999);margin-right:4px}",
    ".gt-mem .gt-btn{width:auto;padding:6px 11px;font-size:11.5px;border-radius:8px}",
    ".gt-mem .gt-btn.line{background:transparent;color:var(--ink,#222);border-color:var(--line,#ddd)}",
    ".gt-memo{order:9;flex-basis:100%;margin:0;padding:8px 12px;border-radius:10px;background:var(--fill,#f3f3f4);font-size:12.5px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}",
    ".gt-sec{margin-top:10px;padding-top:14px;border-top:1px solid var(--line,#ddd);display:flex;flex-direction:column;gap:8px}",
    ".gt-sec h4{margin:0;font-size:11px;font-weight:600;color:var(--muted,#888);letter-spacing:.04em}",
    ".gt-prog{font-size:12px;color:var(--muted,#888);white-space:pre-line;margin:0}",
    ".gt-use{display:flex;flex-direction:column;gap:14px}",
    ".gt-use-row{display:flex;flex-direction:column;gap:6px}",
    ".gt-use-top{display:flex;justify-content:space-between;align-items:baseline;gap:10px;font-size:13px}",
    ".gt-use-top b{font-weight:600}",
    ".gt-use-say{font-size:12px;font-weight:500}.gt-use-say.ok{color:#2f7d4f}.gt-use-say.mid{color:#8a6a12}.gt-use-say.warn{color:#b3261e}",
    ".gt-use-bar{height:8px;border-radius:999px;background:var(--fill,#eee);overflow:hidden}",
    ".gt-use-bar i{display:block;height:100%;border-radius:999px;background:#5aa877}.gt-use-bar i.mid{background:#d6a72a}.gt-use-bar i.warn{background:#d0473c}",
    ".gt-use-row small{font-size:11px;color:var(--muted,#888)}",
    ".gt-use a{font-size:12px;color:var(--ink,#222);text-underline-offset:3px}",
    ".gt-notes{margin-top:0}",
    ".gt-notes .gt-empty{padding:20px 0}",
    ".gt-nick{display:flex;flex-direction:column;align-items:center;padding:6px 0 14px}",
    ".gt-modal .note-send:disabled{opacity:.5}",
    ".gt-modal .note-in .gt-lock{margin-right:-6px;background:transparent;color:var(--muted,#999)}",
    ".gt-modal .note-in .gt-lock:hover{background:transparent;color:var(--ink,#222)}",
    ".gt-modal .note-in .gt-lock[aria-pressed=true]{background:transparent;color:var(--ink,#222)}",
    ".gt-modal .gt-lock svg{transform:none;width:17px;height:17px;display:block}",
    ".gt-modal .gt-lock[aria-pressed=true] svg{stroke-width:2.6}",
    ".gt-hidden{color:var(--muted,#999)}",
    ".gt-modal .gt-inbox{display:block;width:100%;text-align:left;background:none;border:0;border-bottom:1px dotted var(--line,#ddd);padding:12px 2px;cursor:pointer;font:inherit;color:inherit}",
    ".gt-modal .gt-inbox:hover{background:color-mix(in oklab,var(--fill,#eee) 60%,transparent)}",
    ".gt-where{display:block;margin-bottom:3px;font-size:10.5px;color:var(--muted,#999);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    ".gt-lk{display:inline-flex;vertical-align:-2px;margin-right:4px;color:var(--muted,#888)}",
    ".gt-lk svg{width:13px;height:13px}"
  ].join("\n");
  var st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);

  var gate = null;
  function gateBox(){
    if (!gate){ gate = el("div"); gate.id = "gate"; document.body.appendChild(gate); }
    gate.hidden = false; gate.textContent = "";
    var card = el("div", "gt-card"); gate.appendChild(card); return card;
  }
  function showNote(){   // the very first screen for a visitor who isn't signed in
    gateBox().remove();
    var b = el("button", "gt-note wait"), im = el("img"), gone = false; b.type = "button"; b.setAttribute("aria-label", "로그인 화면 열기");
    var open = function(wait){ if (gone) return; gone = true; b.classList.add("off"); setTimeout(function(){ showLogin("login"); gate.querySelector(".gt-card").classList.add("in"); }, wait); };
    im.alt = "僕らの旅をもう一度始めようか"; im.draggable = false; im.width = 1500; im.height = 457;
    im.onload = function(){ b.classList.remove("wait"); }; im.onerror = function(){ open(0); };   // no picture: straight to the login card
    im.src = "note.webp?v=1"; b.addEventListener("click", function(){ open(460); });
    var paper = el("span", "gt-pp"), at = paper, N = 14, FROM = .44, W = (1 - FROM) / N, dim = function(i){ return (.14 * Math.pow(Math.sin(Math.PI * i / N), 2)).toFixed(4); };   // the shade runs on smoothly from strip to strip
    b.style.setProperty("--pic", 'url("' + im.src + '")'); b.style.setProperty("--from", FROM * 100 + "%"); b.style.setProperty("--sw", W);
    paper.appendChild(im);
    for (var k = 0; k < N; k++){   // strip k hangs on strip k-1
      var st = el("span", "gt-st"), f = el("i"); f.style.setProperty("--x", "calc(var(--w)*" + -(FROM + W * k) + ")"); f.style.setProperty("--d", dim(k)); f.style.setProperty("--e", dim(k + 1));
      st.appendChild(f); at.appendChild(st); at = st;
    }
    add(b, el("span", "gt-sh"), paper); gate.appendChild(b);
  }

  function showLogin(mode, msg){
    var card = gateBox(), signup = mode === "signup";
    add(card, el("p", "gt-sub", signup ? "가입 신청을 하면 주인이 확인한 뒤\n들어올 수 있어요." : "회원만 볼 수 있는 홈이에요."));
    var id = el("input", "gt-in"); id.placeholder = "아이디"; id.autocomplete = "username"; id.autocapitalize = "none"; id.spellcheck = false; id.maxLength = 20;
    var pw = el("input", "gt-in"); pw.type = "password"; pw.placeholder = "비밀번호"; pw.autocomplete = signup ? "new-password" : "current-password";
    var pw2 = null;
    var go = el("button", "gt-send"); go.type = "button"; go.setAttribute("aria-label", signup ? "가입 신청" : "들어가기"); go.title = go.getAttribute("aria-label");
    go.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2c.9 0 1.5 1.2 1.5 2.6v4.6l7.5 4.6v2l-7.5-2.3v4.3l2.2 1.6V21L12 20l-3.7 1v-1.6l2.2-1.6v-4.3L3 15.8v-2l7.5-4.6V4.6C10.5 3.2 11.1 2 12 2z"/></svg>';
    var box = function(inp){ var w = el("div", "gt-pw"); add(w, inp, go); return w; };
    add(card, id);
    if (signup) add(card, el("p", "gt-hint", "영문 소문자 · 숫자 · _ 로 3~20자"));
    var memo = null;
    if (signup){
      pw2 = el("input", "gt-in"); pw2.type = "password"; pw2.placeholder = "비밀번호 확인"; pw2.autocomplete = "new-password";
      memo = el("input", "gt-in"); memo.type = "text"; memo.placeholder = "메모"; memo.maxLength = 200; memo.autocomplete = "off";
      add(card, pw, pw2, el("p", "gt-hint", "6자 이상 · 비밀번호를 잊으면 주인에게 초기화를 부탁해야 해요"), memo);
    } else add(card, box(pw));
    var err = el("p", "gt-err", msg || "");
    var sw = el("button", "gt-btn ghost", signup ? "‹ 뒤로가기" : "가입 신청");
    if (signup){   // sign-up: back link on the left, the round send button where the link used to be
      sw.classList.add("gt-back"); go.classList.add("gt-send-row");
      add(card, err, add(el("div", "gt-foot"), sw, go, el("span")));
    } else add(card, err, sw);
    sw.addEventListener("click", function(){ showLogin(signup ? "login" : "signup"); });
    function submit(){
      var u = id.value.trim().toLowerCase(), p = pw.value;
      err.textContent = "";
      if (!ID_RE.test(u)){ err.textContent = "아이디는 영문 소문자, 숫자, _ 로 3~20자예요"; id.focus(); return; }
      if (p.length < 6){ err.textContent = "비밀번호는 6자 이상이에요"; pw.focus(); return; }
      if (signup && p !== pw2.value){ err.textContent = "비밀번호 확인이 달라요"; pw2.focus(); return; }
      if (signup && !memo.value.trim()){ err.textContent = "메모를 써 주세요"; memo.focus(); return; }
      go.disabled = true;
      var job = signup
        ? sb.auth.signUp({ email:emailOf(u), password:p, options:{ data:{ username:u, memo:memo.value.trim().slice(0, 200) } } })
        : sb.auth.signInWithPassword({ email:emailOf(u), password:p });
      job.then(function(r){
        if (r.error) throw r.error;
        if (!r.data.session){ throw { message:"__confirm" }; }
        me = r.data.user; afterLogin();
      }).catch(function(e){
        go.disabled = false;
        var m = (e && e.message) || "";
        if (m === "__confirm") err.textContent = "Supabase에서 'Confirm email'이 켜져 있어요.\n주인에게 꺼 달라고 알려 주세요.";
        else if (/invalid login credentials/i.test(m)) err.textContent = "아이디 또는 비밀번호가 맞지 않아요";
        else if (/already registered|already exists/i.test(m)) err.textContent = "이미 있는 아이디예요";
        else if (/rate limit|too many/i.test(m)) err.textContent = "시도가 너무 많아요. 잠시 뒤 다시 해 주세요";
        else err.textContent = "문제가 생겼어요: " + m;
      });
    }
    go.addEventListener("click", submit);
    [id, pw, pw2, memo].forEach(function(i){ if (i) i.addEventListener("keydown", function(e){ if (e.key === "Enter" && !e.isComposing){ e.preventDefault(); submit(); } }); });
    setTimeout(function(){ id.focus(); }, 50);
  }

  function showWaiting(kind){
    var card = gateBox();
    add(card, el("p", "gt-sub", kind === "rejected"
        ? "가입 신청이 받아들여지지 않았어요."
        : "가입 신청이 접수됐어요 ♪\n주인이 수락하면 들어올 수 있어요.\n\n아이디: " + (profile ? profile.username : "")));
    var again = el("button", "gt-btn", "다시 확인하기"), out = el("button", "gt-btn ghost", "로그아웃");
    if (kind !== "rejected") add(card, again);
    add(card, out);
    again.addEventListener("click", function(){ again.disabled = true; afterLogin(); });
    out.addEventListener("click", logout);
  }

  function logout(){ sb.auth.signOut().then(function(){ location.reload(); }, function(){ location.reload(); }); }

  function loadProfile(){
    return sb.from("profiles").select("id,username,status,is_admin,created_at").eq("id", me.id).maybeSingle().then(function(r){
      if (r.error) throw r.error; profile = r.data; return profile;
    });
  }

  var entered = false;
  function afterLogin(){
    loadProfile().then(function(p){
      if (!p){ showLogin("login", "회원 정보를 찾지 못했어요.\nSupabase 설정문(setup.sql)을 실행했는지 확인해 주세요."); sb.auth.signOut(); return; }
      if (!p.is_admin && p.status === "pending"){ showWaiting("pending"); return; }
      if (!p.is_admin && p.status !== "approved"){ showWaiting("rejected"); return; }
      enter();
    }).catch(function(e){ showLogin("login", "연결하지 못했어요: " + ((e && e.message) || "")); });
  }

  window.__openGuestbook = function(){ if (entered) openGuestbook(); };

  /* members (not the owner) can't right-click, drag or long-press pictures to save them.
     The page's own "이미지 저장" pop-up (.gc-shot) is left alone. This only slows people down: screenshots still work. */
  function guardImages(){
    var st2 = document.createElement("style");
    st2.textContent = "img:not(.gc-shot),video{-webkit-touch-callout:none;-webkit-user-drag:none;user-select:none;-webkit-user-select:none}";
    document.head.appendChild(st2);
    var mine = function(t){ return t && t.closest && !t.closest(".gc-shot") && (t.tagName === "IMG" || t.tagName === "VIDEO" || t.tagName === "CANVAS" || t.closest(".gc-fr,.ph,.frame-inner,.char-oval,.lg-av,.face,.sd-in,.pp-oval")); };
    document.addEventListener("contextmenu", function(e){ if (mine(e.target)) e.preventDefault(); }, true);
    document.addEventListener("dragstart", function(e){ if (mine(e.target)) e.preventDefault(); }, true);
  }
  function enter(){
    if (entered) return; entered = true;
    if (gate){ var c = gate.querySelector(".gt-card"); if (c){ c.textContent = ""; add(c, el("p", "gt-sub", "불러오는 중…")); } }
    window.__canNote = true;
    if (!(profile && profile.is_admin)) guardImages();
    preloadUrls().then(function(){
      startRealtime();
      openGate();
      if (gate) gate.hidden = true;
      buildBar();
    });
  }

  /* ============================================================
     위쪽 작은 메뉴: 방명록 · 회원 관리 · 로그아웃
     ============================================================ */
  var bar = null, pendBadge = null;
  function buildBar(){
    bar = el("nav"); bar.id = "gtBar"; bar.setAttribute("aria-label", "회원 메뉴");
    if (profile && profile.is_admin){
      var mb = el("button", "", "Members"); pendBadge = el("span", "dot"); pendBadge.hidden = true; mb.appendChild(pendBadge);
      mb.addEventListener("click", openMembers); add(bar, mb);
      refreshPending();
      var cb = el("button", "", "Comments"); newBadge = el("span", "dot"); newBadge.hidden = true; cb.appendChild(newBadge);
      cb.addEventListener("click", openInbox); add(bar, cb);
      refreshInbox();
      var inboxT = null;
      changeHooks.push(function(ps){ if (ps.some(function(p){ return /^(stories|pairs|scposts)\//.test(p); })){ clearTimeout(inboxT); inboxT = setTimeout(refreshInbox, 800); } });
    }
    var lo = el("button", "", "Logout"); lo.addEventListener("click", function(){ if (confirm("로그아웃할까요?")) logout(); }); add(bar, lo);
    document.body.appendChild(bar);
  }
  function refreshPending(){
    if (!pendBadge) return;
    sb.from("profiles").select("id", { count:"exact", head:true }).eq("status", "pending").eq("is_admin", false).then(function(r){
      var n = r.count || 0; pendBadge.hidden = !n; pendBadge.textContent = n;
    });
  }

  /* ============================================================
     새 코멘트 모아보기 (주인만)
     ============================================================ */
  var newBadge = null, inboxSeen = 0;
  function ownerIdSet(){
    var s = {}; s[me.id] = 1;
    Object.keys(cache).forEach(function(p){ if (parentOf(p) === "nicks" && cache[p] && cache[p].owner === true) s[idOf(p)] = 1; });
    return s;
  }
  function collectComments(){
    return Promise.all([loadCol("stories"), loadCol("pairs"), loadCol("nicks"), loadCol("site"), loadCol("scposts")]).then(function(){
      var home = cache["site/home"] || {}, pairNames = (home.trip && home.trip.pairs) || {}, mine = ownerIdSet(), out = [];
      inboxSeen = Number((cache["site/inbox"] || {}).seen) || 0;
      var push = function(n, where, go, jump){
        if (!n || typeof n.text !== "string" || !n.text.trim() || mine[n.by || ""] || !n.by) return;
        out.push({ at:Number(n.at) || 0, by:n.by, text:n.text, where:where, go:go, jump:jump || null });
      };
      Object.keys(cache).forEach(function(p){
        var d = cache[p] || {}, c = parentOf(p), id = idOf(p);
        if (c === "stories" && Array.isArray(d.notes)){
          var log = d.type === "log";
          var what = log ? (d.title || "로그") : (d.translation || d.original || "대사");
          d.notes.forEach(function(n){ push(n, (log ? "로그 · " : "대사 · ") + String(what).replace(/\s+/g, " ").slice(0, 60), (log ? "l-" : "r-") + id); });
        }
        if (c === "scposts" && d.pair){   // a member's post in a pair's Secret
          var grp = d.pair.indexOf("grp~") === 0, sp = d.pair.split("~"), lead = (cache["pairs/" + d.pair] || {}).lead; if (!grp && lead && sp[1] === lead) sp.reverse();
          push({ at:d.at, by:d.by, text:d.t || "(대사 인용)" }, "Secret · " + (pairNames[sp.slice().sort().join("|")] || (grp ? "그룹" : "페어")), "p-" + sp[0] + "-" + sp[1], { th:d.th });
        }
        if (c === "pairs" && Array.isArray(d.timelines)){
          var ab = id.split("~"); if (d.lead && ab[1] === d.lead) ab.reverse();
          var pname = pairNames[ab.slice().sort().join("|")] || "페어";
          d.timelines.forEach(function(t){ (t.events || []).forEach(function(e){
            (e.notes || []).forEach(function(n){ push(n, "페어 · " + pname + (e.title ? " · " + e.title : ""), "p-" + ab[0] + "-" + ab[1], { tl:t.id, ev:e.id }); });
          }); });
        }
      });
      out.sort(function(a, b){ return b.at - a.at; });
      return out;
    });
  }
  function refreshInbox(){
    if (!newBadge) return;
    collectComments().then(function(list){
      var n = list.filter(function(x){ return x.at > inboxSeen; }).length;
      newBadge.hidden = !n; newBadge.textContent = n > 99 ? "99+" : n;
    }, function(){});
  }
  function openInbox(){
    modal("Comments", function(body, close){
      var sec = el("section", "notes gt-notes"), lab = el("p", "notes-lab", "New comments"), list = el("div");
      add(sec, lab, list); body.appendChild(sec);
      list.appendChild(el("p", "gt-empty", "불러오는 중…"));
      collectComments().then(function(items){
        var seenBefore = inboxSeen, fresh = items.filter(function(x){ return x.at > seenBefore; }).length;
        var showAll = false;
        function draw(){
          list.textContent = "";
          var shown = showAll ? items.slice(0, 200) : items.filter(function(x){ return x.at > seenBefore; });
          lab.textContent = showAll ? "All comments · " + items.length : "New comments · " + fresh;
          if (!shown.length) list.appendChild(el("p", "gt-empty", showAll ? "아직 회원 코멘트가 없어요" : "새 코멘트가 없어요"));
          shown.forEach(function(x){
            var row = el("button", "note gt-inbox"), p = el("p");
            row.type = "button";
            var nk = (cache["nicks/" + x.by] || {}).name || "익명";
            add(p, el("span", "gt-where", x.where), el("b", "note-nick", nk), document.createTextNode("\u00a0\u00a0"), el("span", "note-tx", x.text),
              el("small", "", (x.at ? ymd(x.at).replace(/\./g, "-") : "") + (x.at > seenBefore ? "  ·  NEW" : "")));
            row.appendChild(p);
            row.addEventListener("click", function(){
              close();
              if (x.jump) window.__pairJump = x.jump.th ? { th:x.jump.th, at:Date.now() } : { tl:x.jump.tl, ev:x.jump.ev, at:Date.now() };   // index.html opens that timeline + scene, or that Secret thread
              if (location.hash.replace(/^#/, "") === x.go){ if (x.jump) window.dispatchEvent(new Event("pairjump")); }
              else location.hash = x.go;
            });
            list.appendChild(row);
          });
          var more = el("button", "gt-btn ghost", showAll ? "새 코멘트만 보기" : "지난 코멘트도 보기");
          more.addEventListener("click", function(){ showAll = !showAll; draw(); });
          list.appendChild(more);
        }
        draw();
        var top = items.length ? items[0].at : 0;
        if (top > seenBefore){
          docRef("site/inbox").set({ seen:Math.max(top, Date.now()) }).then(function(){ inboxSeen = top; if (newBadge){ newBadge.hidden = true; } }, function(){});
        }
      }, function(){ list.textContent = ""; list.appendChild(el("p", "gt-empty", "코멘트를 불러오지 못했어요")); });
    });
  }

  /* modal using the page's own pop-up look */
  function modal(label, build){
    var bg = el("div", "modal-bg"), box = el("section", "widget modal wide gt-modal"), head = el("div", "w-head"), body = el("div", "modal-body");
    var x = el("button", "icon-btn"); x.setAttribute("aria-label", "닫기");
    x.innerHTML = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M2 2l8 8M10 2l-8 8"/></svg>';
    add(head, el("span", "label", label), x); add(box, head, body); bg.appendChild(box);
    function close(){ bg.remove(); document.removeEventListener("keydown", esc); }
    function esc(e){ if (e.key === "Escape") close(); }
    x.addEventListener("click", close);
    bg.addEventListener("click", function(e){ if (e.target === bg) close(); });
    document.addEventListener("keydown", esc);
    document.body.appendChild(bg);
    build(body, close);
    return close;
  }

  /* ---------- 닉네임 ---------- */
  function nickMap(){
    return loadCol("nicks").then(function(){
      var m = {};
      Object.keys(cache).forEach(function(p){ if (parentOf(p) === "nicks"){ var d = cache[p] || {}; m[idOf(p)] = { name:String(d.name || "").slice(0,20), owner:d.owner === true }; } });
      return m;
    });
  }

  /* ============================================================
     방명록
     ============================================================ */
  function openGuestbook(){
    modal("Guestbook", function(body){
      /* same look as the comments under a story: nickname · text · date rows, then the round send box */
      var PLANE = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2c.9 0 1.5 1.2 1.5 2.6v4.6l7.5 4.6v2l-7.5-2.3v4.3l2.2 1.6V21L12 20l-3.7 1v-1.6l2.2-1.6v-4.3L3 15.8v-2l7.5-4.6V4.6C10.5 3.2 11.1 2 12 2z"/></svg>';
      var sec = el("section", "notes gt-notes"), lab = el("p", "notes-lab", "Guestbook"), list = el("div");
      var form = el("div", "note-in"), ta = el("textarea"), send = el("button", "note-send");
      ta.rows = 1; ta.maxLength = 1000; ta.placeholder = "hama nice trip!"; ta.setAttribute("aria-label", "방명록");
      send.type = "button"; send.title = "방명록 남기기"; send.setAttribute("aria-label", "방명록 남기기"); send.innerHTML = PLANE;
      var LOCK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="10.5" width="13" height="10" rx="2"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/></svg>';
      var lock = el("button", "note-send gt-lock"), secret = false;
      lock.type = "button"; lock.innerHTML = LOCK;
      var paintLock = function(){ lock.setAttribute("aria-pressed", String(secret)); lock.title = secret ? "비밀글 (주인만 봐요) · 끄기" : "비밀글로 쓰기"; lock.setAttribute("aria-label", lock.title); };
      lock.addEventListener("click", function(){ secret = !secret; paintLock(); toast(secret ? "비밀글: 나와 주인만 볼 수 있어요" : "모든 회원이 볼 수 있어요"); ta.focus(); });
      paintLock();
      add(form, ta, lock, send);
      add(sec, lab, list, form);
      body.appendChild(sec);
      var grow = function(){ ta.style.height = "auto"; ta.style.height = ta.scrollHeight + "px"; };
      ta.addEventListener("input", grow);
      var nicks = {}, rowsNow = [], ask = null, fix = null;
      function nameOf(uid){
        var n = nicks[uid];
        if (n && n.name) return n.name;
        var owner = Object.keys(nicks).find(function(k){ return nicks[k].owner; });
        if (profile && profile.is_admin && uid === me.id) return owner ? nicks[owner].name : "주인";
        return "익명";
      }
      function btn2(text, cls, fn){ var b = el("button", "btn" + (cls ? " " + cls : ""), text); b.type = "button"; b.addEventListener("click", fn); return b; }
      function draw(rows){
        if (rows) rowsNow = rows; rows = rowsNow;
        list.textContent = ""; lab.textContent = "Guestbook · " + rows.length;
        if (!rows.length){ list.appendChild(el("p", "gt-empty", "아직 방명록이 없어요. 첫 글을 남겨 주세요!")); return; }
        rows.forEach(function(r){
          var row = el("div", "note"), p = el("p"), mine = r.user_id === me.id;
          if (r.hidden){   // someone else's secret post: only that it exists
            var hl = el("span", "gt-lk"); hl.innerHTML = LOCK;
            add(p, add(el("span", "gt-hidden"), hl, document.createTextNode("비밀글입니다")), el("small", "", ymd(r.created_at).replace(/\./g, "-")));
            row.appendChild(p); list.appendChild(row); return;
          }
          if (fix === r.id){   // rewriting it in place, like a comment
            var et = el("textarea", "note-edit"); et.value = r.body; et.maxLength = 1000; et.rows = 1; et.setAttribute("aria-label", "방명록 고치기");
            var eg = function(){ et.style.height = "auto"; et.style.height = et.scrollHeight + "px"; };
            var keep = function(){
              var t = et.value.trim(); if (!t){ et.focus(); return; }
              if (t === r.body){ fix = null; draw(); return; }
              sb.from("guestbook").update({ body:t }).eq("id", r.id).select("id").then(function(q){
                if (q.error || !q.data || !q.data.length){ toast("고치지 못했어요. 다시 시도해 주세요"); return; }
                fix = null; r.body = t; draw();
              });
            };
            et.addEventListener("input", eg);
            et.addEventListener("keydown", function(e){ if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229){ e.preventDefault(); keep(); } else if (e.key === "Escape"){ fix = null; draw(); } });
            row.classList.add("fixing");
            add(row, el("b", "note-nick", nameOf(r.user_id)), et, add(el("div", "note-acts"), btn2("저장", "solid", keep), btn2("취소", "", function(){ fix = null; draw(); })));
            list.appendChild(row);
            setTimeout(function(){ eg(); et.focus(); et.setSelectionRange(et.value.length, et.value.length); }, 0);
            return;
          }
          var nk = el("b", "note-nick", nameOf(r.user_id));
          if (r.secret){ var lk = el("span", "gt-lk"); lk.innerHTML = LOCK; lk.title = "비밀글"; nk.prepend(lk); }
          add(p, nk, document.createTextNode("  "), el("span", "note-tx", r.body), el("small", "", ymd(r.created_at).replace(/\./g, "-")));
          row.appendChild(p);
          if (ask === r.id){   // × pressed: edit (own only) · delete · cancel
            var acts = el("div", "note-acts");
            if (mine) acts.appendChild(btn2("수정", "", function(){ ask = null; fix = r.id; draw(); }));
            add(acts, btn2("삭제", "solid", function(){
              ask = null;
              sb.from("guestbook").delete().eq("id", r.id).then(function(q){ if (q.error) toast("지우지 못했어요"); load(); });
            }), btn2("취소", "", function(){ ask = null; draw(); }));
            row.appendChild(acts);
          } else if (mine || (profile && profile.is_admin)){
            var x = el("button", "icon-btn", "×"); x.type = "button";
            x.title = mine ? "이 방명록 수정 · 삭제" : "이 방명록 삭제"; x.setAttribute("aria-label", x.title);
            x.addEventListener("click", function(){ ask = r.id; fix = null; draw(); });
            row.appendChild(x);
          }
          list.appendChild(row);
        });
      }
      function load(){
        Promise.all([nickMap(), sb.rpc("guestbook_feed")]).then(function(r){
          nicks = r[0];
          if (r[1].error) throw r[1].error;
          draw(r[1].data || []);
        }).catch(function(){ list.textContent = ""; list.appendChild(el("p", "gt-empty", "방명록을 불러오지 못했어요")); });
      }
      function post(){
        var t = ta.value.trim(); if (!t){ ta.focus(); return; }
        var mine = nicks[me.id];
        if (!(profile && profile.is_admin) && !(mine && mine.name)){ askNick(function(){ post(); }); return; }
        send.disabled = true;
        sb.from("guestbook").insert(secret ? { body:t, secret:true } : { body:t }).then(function(r){
          send.disabled = false;
          if (r.error){ toast("남기지 못했어요. 다시 시도해 주세요"); return; }
          ta.value = ""; grow(); ta.focus(); secret = false; paintLock(); load();
        });
      }
      function askNick(then){
        if (body.querySelector(".gt-nick")) return;
        var box = el("div", "gt-nick"), f = el("div", "note-in nick-in"), inp = el("input"), ok = el("button", "note-send");
        inp.type = "text"; inp.maxLength = 20; inp.placeholder = "hama nice trip!"; inp.setAttribute("aria-label", "닉네임");
        ok.type = "button"; ok.title = "닉네임 정하기"; ok.setAttribute("aria-label", "닉네임 정하기"); ok.innerHTML = PLANE;
        var pick = window.__nickPicker ? window.__nickPicker() : null;   // the profile colour, the same circles as the page's own nickname window
        add(box, el("p", "nick-lab", "닉네임 입력 (변경 불가)"), add(f, inp, ok), pick && pick.node);
        body.insertBefore(box, sec);
        inp.focus();
        var save = function(){
          var n = inp.value.trim(); if (!n){ inp.focus(); return; }
          if (Object.keys(nicks).some(function(k){ return k !== me.id && nicks[k].name === n; })){ toast("이미 있는 닉네임이에요. 다른 닉네임을 써 주세요"); return; }
          var col = pick ? pick.get() : ""; if (pick && !col) return;
          ok.disabled = true;
          docRef("nicks/" + me.id).set(col ? { name:n, c:col, at:Date.now() } : { name:n, at:Date.now() }).then(function(){
            nicks[me.id] = { name:n, owner:false }; box.remove(); then();
          }, function(){ ok.disabled = false; toast("닉네임을 저장하지 못했어요"); });
        };
        ok.addEventListener("click", save);
        inp.addEventListener("keydown", function(e){ if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229){ e.preventDefault(); save(); } });
      }
      send.addEventListener("click", post);
      ta.addEventListener("keydown", function(e){ if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229){ e.preventDefault(); post(); } });   // Enter sends, Shift+Enter breaks the line
      load();
      setTimeout(function(){ ta.focus(); }, 50);
    });
  }

  /* ============================================================
     회원 관리 (주인만)
     ============================================================ */
  function openMembers(){
    modal("Members", function(body){
      var tabs = el("div", "gt-tabs"), list = el("div", "gt-list"), cur = "pending", rows = [], nicks = null;   // nicks: member id -> { name }, null until they are here
      var T = [["pending", "대기"], ["approved", "승인됨"], ["rejected", "거절됨"]];
      T.forEach(function(t){
        var b = el("button", "", t[1]); b.dataset.k = t[0];
        b.addEventListener("click", function(){ cur = t[0]; draw(); });
        tabs.appendChild(b);
      });
      add(body, tabs, list);

      function setStatus(r, s){
        sb.from("profiles").update({ status:s }).eq("id", r.id).then(function(q){
          if (q.error){ toast("바꾸지 못했어요"); return; }
          r.status = s; draw(); refreshPending();
          toast(s === "approved" ? r.username + " 님을 수락했어요" : s === "rejected" ? r.username + " 님을 거절했어요" : "대기로 돌렸어요");
        });
      }
      function resetPw(r){
        var np = prompt(r.username + " 님의 새 비밀번호 (6자 이상)");
        if (np == null) return;
        if (np.length < 6){ toast("6자 이상으로 정해 주세요"); return; }
        sb.rpc("admin_set_password", { target:r.id, new_password:np }).then(function(q){
          toast(q.error ? "바꾸지 못했어요" : "비밀번호를 바꿨어요. 본인에게 알려 주세요");
        });
      }
      function remove(r){
        if (!confirm(r.username + " 님의 계정을 완전히 지울까요? 되돌릴 수 없어요.")) return;
        sb.rpc("admin_delete_user", { target:r.id }).then(function(q){
          if (q.error){ toast("지우지 못했어요"); return; }
          rows = rows.filter(function(x){ return x !== r; }); draw(); refreshPending();
        });
      }
      function btn(text, cls, fn){ var b = el("button", "gt-btn" + (cls ? " " + cls : ""), text); b.addEventListener("click", fn); return b; }
      function draw(){
        Array.prototype.forEach.call(tabs.children, function(b){
          var n = rows.filter(function(r){ return !r.is_admin && r.status === b.dataset.k; }).length;
          b.setAttribute("aria-selected", String(b.dataset.k === cur));
          b.textContent = T.find(function(t){ return t[0] === b.dataset.k; })[1] + " " + n;
        });
        list.textContent = "";
        var show = rows.filter(function(r){ return !r.is_admin && r.status === cur; });
        if (!show.length){ list.appendChild(el("p", "gt-empty", cur === "pending" ? "새 가입 신청이 없어요" : "아무도 없어요")); return; }
        show.forEach(function(r){
          var row = el("div", "gt-mem");
          var who = el("strong", "", r.username), nk = nicks && nicks[r.id] && nicks[r.id].name;
          if (nk){   // the nickname they chose, with their colour
            var nl = el("span", "gt-mnick"), dot = el("i"); dot.style.background = (window.__nickCol && window.__nickCol(r.id)) || "#d5d7de";
            add(nl, dot, el("span", "", nk)); who.appendChild(nl);
          } else if (nicks && r.status === "approved") who.appendChild(el("span", "gt-mnick", "닉네임 아직 없음"));
          add(row, who, el("small", "", ymd(r.created_at)));
          if (r.memo) row.appendChild(el("p", "gt-memo", r.memo));
          if (r.status === "pending") add(row, btn("수락", "", function(){ setStatus(r, "approved"); }), btn("거절", "line", function(){ setStatus(r, "rejected"); }));
          if (r.status === "approved") add(row, btn("비번 초기화", "line", function(){ resetPw(r); }), btn("내보내기", "line", function(){ if (confirm(r.username + " 님을 거절 목록으로 옮길까요? 더 이상 홈을 볼 수 없어요.")) setStatus(r, "rejected"); }));
          if (r.status === "rejected") add(row, btn("수락", "", function(){ setStatus(r, "approved"); }), btn("계정 삭제", "line", function(){ remove(r); }));
          list.appendChild(row);
        });
      }
      list.appendChild(el("p", "gt-empty", "불러오는 중…"));
      sb.from("profiles").select("*").order("created_at", { ascending:false }).then(function(q){
        if (q.error){ list.textContent = ""; list.appendChild(el("p", "gt-empty", "목록을 불러오지 못했어요")); return; }
        rows = q.data || []; draw();
        nickMap().then(function(m){ nicks = m; draw(); }, function(){});
      });

      /* 용량: how full the free plan is, in plain words */
      var use = el("div", "gt-sec"); add(use, el("h4", "", "용량 (무료 플랜 기준)"));
      var useBody = el("div", "gt-use"); use.appendChild(useBody); useBody.appendChild(el("p", "gt-prog", "불러오는 중…"));
      body.appendChild(use);
      sb.rpc("admin_usage").then(function(q){
        useBody.textContent = "";
        if (q.error || !q.data){ useBody.appendChild(el("p", "gt-prog", "용량을 불러오지 못했어요.\nSupabase에서 용량용 설정문(admin_usage)을 실행했는지 확인해 주세요.")); return; }
        var d = q.data, MB = 1048576;
        var fmt = function(b){ return b >= 1024 * MB ? (b / 1024 / MB).toFixed(2) + " GB" : (b / MB).toFixed(1) + " MB"; };
        var say = function(p){ return p < .5 ? ["넉넉해요", "ok"] : p < .8 ? ["절반 넘었어요 · 아직 괜찮아요", "mid"] : p < .95 ? ["곧 차요 · 정리가 필요해요", "warn"] : ["거의 다 찼어요", "warn"]; };
        var row = function(name, used, cap, extra){
          var p = Math.min(1, used / cap), s = say(p), r = el("div", "gt-use-row");
          var top = el("div", "gt-use-top"); add(top, el("b", "", name), el("span", "gt-use-say " + s[1], s[0]));
          var bar = el("div", "gt-use-bar"), fill = el("i"); fill.style.width = Math.max(1.5, p * 100) + "%"; fill.className = s[1]; bar.appendChild(fill);
          add(r, top, bar, el("small", "", fmt(used) + " / " + fmt(cap) + " 사용 (" + Math.round(p * 100) + "%)" + (extra ? " · " + extra : "")));
          useBody.appendChild(r);
        };
        var avg = d.files ? d.storage_bytes / d.files : 150 * 1024, left = Math.max(0, 1024 * MB - d.storage_bytes);
        row("사진 · 영상", d.storage_bytes, 1024 * MB, "지금 크기로 약 " + Math.floor(left / avg).toLocaleString() + "개 더 올릴 수 있어요");
        row("글 · 대사 · 코멘트", d.db_bytes, 500 * MB, "기본 시스템 몫이 포함된 수치예요");
        var note = el("p", "gt-prog");
        note.textContent = "회원 " + d.members + "명 · 가입 대기 " + d.pending + "명 · 방명록 " + d.guestbook + "개\n" +
          "이번 달 전송량(회원들이 사진을 볼 때 쓰는 양, 월 5GB)은 여기서 못 봐요. Supabase → Usage 페이지에서 확인할 수 있어요.";
        var a = el("a", "", "Supabase Usage 열기"); a.href = "https://supabase.com/dashboard/org/_/usage"; a.target = "_blank"; a.rel = "noopener";
        add(useBody, note, a);
      });

      /* 예전 홈 데이터 가져오기 */
      var sec = el("div", "gt-sec"), file = el("input"), pick = el("button", "gt-btn line", "예전 홈 데이터 가져오기 (.zip)"), prog = el("p", "gt-prog");
      file.type = "file"; file.accept = ".zip,application/zip"; file.hidden = true;
      pick.style.cssText = "background:transparent;color:var(--ink);border-color:var(--line)";
      add(sec, el("h4", "", "DATA"), pick, file, prog);
      body.appendChild(sec);
      pick.addEventListener("click", function(){ file.click(); });
      file.addEventListener("change", function(){ var f = file.files[0]; file.value = ""; if (f) importZip(f, prog, pick); });
    });
  }

  function loadScript(src){
    return new Promise(function(res, rej){ var s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
  }
  function importZip(f, out, btnEl){
    if (!confirm("예전 홈의 내용과 사진을 지금 홈으로 옮길까요?\n같은 이름의 내용은 덮어써요.")) return;
    btnEl.disabled = true; out.textContent = "파일 여는 중…";
    (window.JSZip ? Promise.resolve() : loadScript("lib/jszip.min.js")).then(function(){ return JSZip.loadAsync(f); }).then(function(zip){
      var dj = zip.file("docs.json"), aj = zip.file("assets.json");
      if (!dj) throw new Error("docs.json이 없는 파일이에요");
      return Promise.all([dj.async("string"), aj ? aj.async("string") : "[]"]).then(function(t){
        var docs = JSON.parse(t[0]), assets = JSON.parse(t[1]), done = 0, failed = [];
        out.textContent = "사진 올리는 중… 0 / " + assets.length;
        var i = 0;
        function nextAsset(){
          if (i >= assets.length) return Promise.resolve();
          var a = assets[i++], zf = zip.file("assets/" + a.id);
          if (!zf){ failed.push(a.id); return nextAsset(); }
          return zf.async("blob").then(function(b){
            return sb.storage.from("assets").upload(a.id, b, { contentType:a.type || "application/octet-stream", cacheControl:"31536000", upsert:true });
          }).then(function(r){
            if (r.error) failed.push(a.id);
            done++; out.textContent = "사진 올리는 중… " + done + " / " + assets.length;
            return nextAsset();
          }, function(){ failed.push(a.id); return nextAsset(); });
        }
        var workers = []; for (var w = 0; w < 4; w++) workers.push(nextAsset());
        return Promise.all(workers).then(function(){
          out.textContent = "내용 올리는 중… 0 / " + docs.length;
          var rows = docs.map(function(d){ return { path:d.path, coll:parentOf(d.path), data:d.data }; }), k = 0, put = 0;
          function chunk(){
            if (k >= rows.length) return Promise.resolve();
            var part = rows.slice(k, k + 40); k += 40;
            return sb.from("docs").upsert(part, { onConflict:"path" }).then(function(r){
              if (r.error) throw r.error;
              put += part.length; out.textContent = "내용 올리는 중… " + put + " / " + rows.length;
              return chunk();
            });
          }
          return chunk().then(function(){
            out.textContent = "다 옮겼어요! 사진 " + (assets.length - failed.length) + "개, 내용 " + rows.length + "개" +
              (failed.length ? "\n(사진 " + failed.length + "개는 올리지 못했어요. 한 번 더 가져오기를 누르면 다시 시도해요)" : "") + "\n3초 뒤 새로고침할게요.";
            setTimeout(function(){ location.reload(); }, 3000);
          });
        });
      });
    }).catch(function(e){
      btnEl.disabled = false;
      out.textContent = "가져오지 못했어요: " + ((e && e.message) || e);
    });
  }

  /* ---------- 시작 ---------- */
  function start(){
    sb.auth.getSession().then(function(r){
      var s = r.data && r.data.session;
      if (s){ me = s.user; afterLogin(); } else showNote();
    }, function(){ showLogin("login"); });
  }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
})();
