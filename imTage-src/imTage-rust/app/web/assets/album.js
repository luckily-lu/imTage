(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const app = $("app"), wall = $("wall"), scroller = $("scroller");
  document.querySelectorAll("[data-icon]").forEach(n=>n.innerHTML=albumIcon(n.dataset.icon));
  const fmtCount=new Intl.NumberFormat();
  const pages={photos:"照片",tags:"标签",folders:"文件夹",favorites:"已收藏",trash:"回收站"};
  const pageOrder={photos:0,tags:1,folders:2,favorites:3,trash:4};
  const navIcons={photos:"photo",tags:"tags",folders:"folder",favorites:"heart",trash:"trash"};
  const navEl=$("navigation");
  const dockLens=document.createElement("span");dockLens.className="dock-hover-lens";dockLens.setAttribute("aria-hidden","true");
  const dockDrop=document.createElement("span");dockDrop.className="dock-travel-drop";dockDrop.setAttribute("aria-hidden","true");
  navEl.append(dockLens,dockDrop);
  Object.entries(navIcons).forEach(([key,symbol])=>{
    const btn=document.createElement("button"); btn.dataset.page=key;btn.title=pages[key];
    btn.innerHTML=albumIcon(symbol)+'<span class="dock-label">'+pages[key]+'</span>';
    navEl.append(btn);
  });

  // Input modality tracking for keyboard-only focus rings
  let lastInputKeyboard=false;
  document.addEventListener("pointerdown",()=>{lastInputKeyboard=false;},true);
  document.addEventListener("keydown",e=>{
    if(["Tab","ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Enter"," ","Escape","Home","End","PageUp","PageDown"].includes(e.key))lastInputKeyboard=true;
  },true);
  window.albumKeyboardModality=()=>lastInputKeyboard;

  // Frameless window caption, edge resize & drag integration
  if(window.imTageDesktop)document.documentElement.classList.add("win-frameless");
  const winPost=msg=>window.ipc?.postMessage(msg);
  const nonDragSelector="button,input,a,summary,label,[role='button'],.av-heading,.av-top-right,.av-bottom,.av-panel,.av-dock,.av-title,.av-film-shell";
  window.attachWinDrag=el=>{
    if(!el)return;
    el.addEventListener("pointerdown",e=>{
      if(e.button!==0||e.target.closest(nonDragSelector))return;
      e.preventDefault();
      const sx=e.clientX,sy=e.clientY;
      const ac=new AbortController();
      window.addEventListener("pointermove",mv=>{
        if((mv.buttons&1)===0){ac.abort();return;}
        if(Math.hypot(mv.clientX-sx,mv.clientY-sy)>=2){ac.abort();winPost("win:drag");}
      },{signal:ac.signal,passive:true});
      window.addEventListener("pointerup",()=>ac.abort(),{once:true,signal:ac.signal});
      window.addEventListener("pointercancel",()=>ac.abort(),{once:true,signal:ac.signal});
    });
    el.addEventListener("dblclick",e=>{
      if(!e.target.closest(nonDragSelector))winPost("win:toggle-max");
    });
    el.addEventListener("contextmenu",e=>{
      if(e.target.closest(nonDragSelector))return;
      e.preventDefault();
      winPost("win:sysmenu");
    });
  };
  $("win-resize-nw")?.addEventListener("pointerdown",e=>{if(e.button===0)winPost("win:resize-nw");});
  $("win-resize-n")?.addEventListener("pointerdown",e=>{if(e.button===0)winPost("win:resize-n");});
  $("win-resize-ne")?.addEventListener("pointerdown",e=>{if(e.button===0)winPost("win:resize-ne");});
  window.attachWinDrag($("win-titlebar"));
  $("win-min")?.addEventListener("click",e=>{if(e.detail>0)e.currentTarget.blur();winPost("win:minimize");});
  $("win-max")?.addEventListener("click",e=>{if(e.detail>0)e.currentTarget.blur();winPost("win:toggle-max");});
  $("win-close")?.addEventListener("click",e=>{if(e.detail>0)e.currentTarget.blur();winPost("win:close");});
  function syncWinMax(){
    const max=document.documentElement.dataset.maximized==="true";
    for(const btn of document.querySelectorAll("#win-max, #viewer .av-win-max")){
      btn.title=max?"还原":"最大化";btn.setAttribute("aria-label",btn.title);
      btn.innerHTML=albumIcon(max?"winRestore":"winMax");
    }
  }
  new MutationObserver(syncWinMax).observe(document.documentElement,{attributes:true,attributeFilter:["data-maximized"]});
  syncWinMax();

  // Floating frosted-glass overlay scrollbar for main scroller
  const sbEl=$("wall-scrollbar"), sbThumb=sbEl?.querySelector(".wall-sb-thumb");
  let syncWallScrollbar=()=>{};
  if(sbEl&&sbThumb){
    let sbIdle=0, sbDrag=null;
    const metrics=()=>{
      const maxScroll=Math.max(0,scroller.scrollHeight-scroller.clientHeight);
      const trackH=sbEl.clientHeight;
      if(maxScroll<=6||trackH<=0)return null;
      const thumbH=Math.max(36,Math.min(trackH,Math.round(trackH*(scroller.clientHeight/scroller.scrollHeight))));
      const travel=Math.max(0,trackH-thumbH);
      const thumbY=travel?Math.round((scroller.scrollTop/maxScroll)*travel):0;
      return {maxScroll,trackH,thumbH,travel,thumbY};
    };
    syncWallScrollbar=()=>{
      const m=metrics();
      if(!m){sbEl.classList.remove("is-scrollable","is-active");return;}
      sbEl.classList.add("is-scrollable");
      sbThumb.style.height=m.thumbH+"px";
      sbThumb.style.transform=`translateY(${m.thumbY}px)`;
    };
    const pingActive=()=>{
      if(!sbEl.classList.contains("is-scrollable"))return;
      sbEl.classList.add("is-active");
      clearTimeout(sbIdle);
      sbIdle=setTimeout(()=>sbEl.classList.remove("is-active"),1400);
    };
    scroller.addEventListener("scroll",()=>{syncWallScrollbar();pingActive();},{passive:true});
    sbEl.addEventListener("pointerdown",e=>{
      if(e.button!==0)return;
      stopWallScroll();
      const m=metrics();if(!m)return;
      e.preventDefault();
      const rect=sbEl.getBoundingClientRect();
      const onThumb=e.target===sbThumb||sbThumb.contains(e.target);
      let startScroll=scroller.scrollTop;
      if(!onThumb&&m.travel>0){
        const ratio=Math.max(0,Math.min(1,(e.clientY-rect.top-m.thumbH/2)/m.travel));
        scroller.scrollTop=ratio*m.maxScroll;
        startScroll=scroller.scrollTop;
      }
      sbDrag={id:e.pointerId,startY:e.clientY,startScroll};
      sbEl.classList.add("is-dragging","is-active");
      clearTimeout(sbIdle);
      sbEl.setPointerCapture(e.pointerId);
    });
    sbEl.addEventListener("pointermove",e=>{
      if(!sbDrag||e.pointerId!==sbDrag.id)return;
      const m=metrics();if(!m||m.travel<=0)return;
      const dy=e.clientY-sbDrag.startY;
      scroller.scrollTop=Math.max(0,Math.min(m.maxScroll,sbDrag.startScroll+(dy/m.travel)*m.maxScroll));
    });
    const endSbDrag=e=>{
      if(!sbDrag||(e&&e.pointerId!==sbDrag.id))return;
      sbDrag=null;
      sbEl.classList.remove("is-dragging");
      pingActive();
    };
    sbEl.addEventListener("pointerup",endSbDrag);
    sbEl.addEventListener("pointercancel",endSbDrag);
    sbEl.addEventListener("wheel",e=>{
      if(e.ctrlKey||e.metaKey||e.altKey)return;
      let dy=e.deltaY;
      if(e.deltaMode===WheelEvent.DOM_DELTA_LINE)dy*=32;
      else if(e.deltaMode===WheelEvent.DOM_DELTA_PAGE)dy*=scroller.clientHeight*0.85;
      if(!dy)return;
      e.preventDefault();
      scroller.scrollTop+=dy;
    },{passive:false});
    window.addEventListener("resize",syncWallScrollbar);
    const sbObs=new ResizeObserver(syncWallScrollbar);
    sbObs.observe(scroller);sbObs.observe(wall);
    const sec=$("section-body");if(sec)sbObs.observe(sec);
  }

  const live=window.imTageDesktop ? HostLibrary.create(()=>render(),visibleWallRows) : null;
  const photos=[...(window.ALBUM_PHOTOS||[])];
  const settings={seconds:5,density:"standard",reduceMotion:matchMedia("(prefers-reduced-motion: reduce)").matches,...window.DesktopSettings?.preferences()};
  const state={page:"photos",folder:"",tag:"",query:"",sort:"latest",density:["large","standard","small"].includes(settings.density)?settings.density:"standard",focused:"",selectMode:false,selected:new Set(),photos,
    favorites:new Set(photos.filter((_,i)=>[2,4,7].includes(i)).map(p=>p.id)),trash:new Set()};
  const bookmarks=new Set(["摄影","夜色","插画","植物","粉色"].filter(t=>photos.some(p=>p.tags.includes(t))));
  Object.assign(state,{scopeFolder:"",include:[],exclude:[],categoryPath:[],savedTags:false,tagSort:"count",tagViewMode:"grid",tagDraft:{include:[],exclude:[]},randomSeed:""});
  document.documentElement.dataset.reduce=String(settings.reduceMotion);
  const path=[],tabStates=new Map(),tiles=new Map();
  let randomRanks=new Map(), messageTimer=0, selectingFrom="";
  const undoStack=[], purgedIds=new Set();
  let deferredRefresh=false, pendingLibraryRefresh=false;
  let layoutKey="", layoutBoxes=[], layoutById=new Map(), layoutHeights=[], layoutWallHeight=0, layoutCount=0;
  let scrollSyncRaf=0;
  let sessionColumns=null;
  let quickFilter=null;
  let lastTagsCatalog=null, tagsCatalogFetchKey="", tagsCatalogRequest;
  let renderedWallScopeId="", pendingWallAnim="", wallLoadingTimer=0;
  let wallScrollTarget=0, wallScrollRaf=0, wallScrollLastTs=0;
  let header;
  let searchMorph;
  let searchReturnScroll=0;
  let writing=false;
  const isFavorite=p=>live?p.favorite:state.favorites.has(p.id);
  const isInlineTagPhotos=()=>Boolean(live&&state.page==="tags"&&(state.include.length>0||state.exclude.length>0||!!state.tag));
  function stopWallScroll(){
    if(wallScrollRaf){cancelAnimationFrame(wallScrollRaf);wallScrollRaf=0;}
    wallScrollLastTs=0;
  }
  function scrollWall(dir,isRepeat=false){
    const maxScroll=Math.max(0,scroller.scrollHeight-scroller.clientHeight);
    if(maxScroll<=0)return;
    const base=Math.round(Math.max(260,Math.min(540,scroller.clientHeight*0.50)));
    const step=dir*(isRepeat?Math.round(base*0.52):base);
    const anchor=wallScrollRaf?wallScrollTarget:scroller.scrollTop;
    wallScrollTarget=Math.max(0,Math.min(maxScroll,anchor+step));
    if(reduce()){
      stopWallScroll();
      scroller.scrollTop=wallScrollTarget;
      return;
    }
    if(wallScrollRaf)return;
    const tick=ts=>{
      const dt=wallScrollLastTs?Math.min(0.05,Math.max(0.001,(ts-wallScrollLastTs)/1000)):0.016;
      wallScrollLastTs=ts;
      const cur=scroller.scrollTop;
      const diff=wallScrollTarget-cur;
      if(Math.abs(diff)<0.8){
        scroller.scrollTop=wallScrollTarget;
        wallScrollRaf=0;wallScrollLastTs=0;
        return;
      }
      scroller.scrollTop=cur+diff*(1-Math.exp(-13*dt));
      wallScrollRaf=requestAnimationFrame(tick);
    };
    wallScrollRaf=requestAnimationFrame(tick);
  }
  scroller.addEventListener("wheel",()=>stopWallScroll(),{passive:true});
  function ensureTagsCatalog(force=false){
    if(!live)return;
    const params={};
    if(state.scopeFolder)params.folder=state.scopeFolder;
    if(state.savedTags)params.bookmarked="true";
    if(!state.savedTags&&state.categoryPath[0])params.category=state.categoryPath[0];
    if(!state.savedTags&&state.categoryPath.length>1)params.subcategory=state.categoryPath.slice(1).join(",");
    params.sort=state.tagSort==="name"?"name":"count";
    params.limit="240";params.offset="0";
    const key=JSON.stringify(params);
    if(!force&&tagsCatalogFetchKey===key&&(lastTagsCatalog||tagsCatalogRequest))return;
    tagsCatalogRequest?.abort();
    const request=new AbortController();
    tagsCatalogFetchKey=key;tagsCatalogRequest=request;
    HostLibrary.json(HostLibrary.endpoint("/v1/tags",params),{signal:request.signal}).then(res=>{
      if(tagsCatalogRequest!==request||tagsCatalogFetchKey!==key)return;
      lastTagsCatalog=res;
      if(isInlineTagPhotos())render();
    }).catch(()=>{}).finally(()=>{
      if(tagsCatalogRequest===request)tagsCatalogRequest=undefined;
    });
  }
  function refreshLibrary(){
    tagsCatalogFetchKey="";
    if(!isInlineTagPhotos())lastTagsCatalog=null;
    else ensureTagsCatalog(true);
    return live?live.refresh():render();
  }
  let rescanWatchTimer=0, rescanWatchGeneration=0;
  function stopRescanWatch(){clearTimeout(rescanWatchTimer);rescanWatchTimer=0;rescanWatchGeneration++;}
  function watchRescanProgress(startRevision){
    if(!live)return;
    stopRescanWatch();
    const gen=rescanWatchGeneration, deadline=Date.now()+180000;
    let lastSeenRev=startRevision;
    const tick=async()=>{
      if(gen!==rescanWatchGeneration||Date.now()>deadline){stopRescanWatch();return;}
      if(document.hidden){rescanWatchTimer=setTimeout(tick,1500);return;}
      try{
        const [revRes,tasksRes]=await Promise.all([
          HostLibrary.json("/v1/revision"),
          HostLibrary.json("/v1/admin/tasks")
        ]);
        if(gen!==rescanWatchGeneration)return;
        const nextRev=Number(revRes?.revision??0);
        const hasActive=Boolean(tasksRes?.items?.some(t=>["queued","counting","running"].includes(t.state)));
        if(nextRev>lastSeenRev){
          lastSeenRev=nextRev;
          if(AlbumSettings.isOpen()){
            pendingLibraryRefresh=true;
            deferredRefresh=true;
          }else if(!state.selectMode&&!AlbumPopover.isOpen()){
            await refreshLibrary();
          }else{
            const ub=$("pending-library-update");
            if(ub){ub.textContent="图库有更新";ub.hidden=false;header?.update();}
          }
        }
        if(!hasActive){stopRescanWatch();return;}
      }catch{
        stopRescanWatch();
        return;
      }
      rescanWatchTimer=setTimeout(tick,1500);
    };
    rescanWatchTimer=setTimeout(tick,1500);
  }
  async function refreshAndRescan(){
    const startRev=Number(live?.current()?.revision??0);
    const refreshTask=refreshLibrary();
    if(!live||!window.imTageDesktop){
      await refreshTask;
      notice("已刷新当前页");
      return;
    }
    try{
      const res=await HostLibrary.json("/v1/admin/rescan",{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({all:true})
      });
      await refreshTask;
      if((res?.queued||0)>0){
        notice(`已刷新，正在重新扫描 ${res.queued} 个文件夹`);
        watchRescanProgress(startRev);
      }else if((res?.active||0)>0){
        notice("已刷新，图库正在后台扫描中");
        watchRescanProgress(startRev);
      }else if((res?.sources??0)===0){
        notice("已刷新当前页");
      }else{
        notice("已刷新（已导入目录暂不可达）");
      }
    }catch(err){
      await refreshTask;
      notice(err?.message||"已刷新当前页");
    }
  }
  function countTagFilter(inc,exc,signal){
    return live.countPhotos({
      folder:state.scopeFolder||"",
      include:inc.map(t=>t.id).join(","),
      exclude:exc.map(t=>t.id).join(","),
      favorites:state.page==="favorites"?"true":"",
      trash:state.page==="trash"?"true":"",
    },signal);
  }
  function syncTagHeading(){
    const wasFiltered=Boolean(state.tag);
    state.tag=AlbumSections.tagHeading(state.include,state.exclude,true);
    if(!state.tag)state.sort="latest";
    else if(!wasFiltered||(state.sort==="fit"&&!state.include.length)){
      state.sort="random";
      reshuffle();
    }
  }
  function applyTagFilter(inc,exc,keepScroll=false){
    state.include=[...inc];
    state.exclude=[...exc];
    syncTagHeading();
    clearSelection();
    pendingWallAnim="view-fade-in";
    render({keepScroll});
  }
  function openInlineTagFilter(inc,exc){
    cancelPendingPreview();
    closeQuickFilter();
    api.closeMenu?.();
    state.include=[...inc];
    state.exclude=[...exc];
    state.tagDraft={include:[],exclude:[]};
    syncTagHeading();
    clearSelection();
    pendingWallAnim="view-fade-in";
    render({keepScroll:true});
    scrollToInlineResults();
  }
  function scrollToInlineResults(){
    requestAnimationFrame(()=>{
      const headEl=$("section-body")?.querySelector(".tag-inline-head");
      if(!headEl)return;
      const compactH=parseFloat(getComputedStyle($("page-head")).getPropertyValue("--gh-compact"))||102;
      const rect=headEl.getBoundingClientRect();
      if(rect.top>app.clientHeight-160||rect.top<compactH){
        scroller.scrollTo({top:Math.max(0,scroller.scrollTop+rect.top-compactH-12),behavior:reduce()?"auto":"smooth"});
      }
    });
  }
  function exitInlineTagPhotos(keepScroll=true){
    if(!isInlineTagPhotos())return;
    cancelPendingPreview();
    state.include=[];state.exclude=[];state.tag="";
    if(state.sort==="fit")state.sort="latest";
    clearSelection();
    render({keepScroll});
  }
  function quickFilterCountText(){
    if(!live||!isGrid())return "";
    const scope=live.current();
    const visible=items();
    if(scope?.loading&&!visible.length)return "统计中…";
    if(scope?.done)return visible.length+" 张";
    return visible.length?visible.length+"+ 张":"0 张";
  }
  function closeQuickFilter(){
    quickFilter?.close?.();
    quickFilter=null;
  }
  async function chooseFilter(kind,anchor=$("more")){
    if(kind==="folder"){
      closeQuickFilter();
      const selected=[{id:state.scopeFolder,name:state.folder}];
      const value=await AlbumSections.choose({
        title:"文件夹范围",
        multiple:false,allLabel:"全部文件夹",selected,
        async load(q){
          const result=await HostLibrary.json("/v1/folders");
          return result.items.filter(f=>f.name.toLocaleLowerCase().includes(q.toLocaleLowerCase()));
        }
      });
      if(value===undefined)return;
      state.scopeFolder=value.id;state.folder=value.id?value.name:"";lastTagsCatalog=null;
      clearSelection();render({keepScroll:false});
      return;
    }
    if(quickFilter?.isOpen()){
      closeQuickFilter();
      return;
    }
    const fromTitle=anchor!==$("more"),inline=isInlineTagPhotos();
    quickFilter=AlbumSections.openQuickFilter({
      anchor,
      align:fromTitle?"start":"end",
      include:state.include,
      exclude:state.exclude,
      folder:state.scopeFolder||"",
      countText:quickFilterCountText(),
      loadTags(params){
        return HostLibrary.json(HostLibrary.endpoint("/v1/tags",{...params,folder:state.scopeFolder||""}));
      },
      onChange(next){
        applyTagFilter(next.include,next.exclude,inline);
        if(inline&&!isInlineTagPhotos())$("more").focus({preventScroll:true});
      },
      onClose(){
        if(fromTitle)anchor.setAttribute("aria-expanded","false");
        quickFilter=null;
      }
    });
    if(fromTitle)anchor.setAttribute("aria-expanded","true");
  }
  async function hostChange(action,rows,options,label,inverse,inverseOptions={},meta={}){
    if(writing||!rows.length)return false;
    writing=true;
    try {
      const {succeeded,failed}=await live.apply(action,rows,options);
      const byId=new Map(succeeded.map(row=>[row.id,row.version]));
      for(const row of rows){
        if(!byId.has(row.id))continue;
        row.version=byId.get(row.id);
        if(action==="favorite")row.favorite=options.value;
        if(action==="bookmark")row.bookmarked=options.value;
        if(action==="trash"||action==="restore")row.trashed=action==="trash";
        if(action==="system_recycle")purgedIds.add(row.id);
      }
      if(action==="bookmark"&&succeeded.length){
        const tagId=options.tag;
        for(const arr of [state.include,state.exclude,state.tagDraft.include,state.tagDraft.exclude]){
          const hit=arr.find(t=>t.id===tagId);
          if(hit)hit.bookmarked=options.value;
        }
      }
      if(["favorite","trash","restore","system_recycle"].includes(action))clearSelection();
      if(["tag_add","tag_clear","tag_block"].includes(action)){
        // The reader reloads the edited photo immediately. Refresh the wall independently.
        void refreshLibrary().catch(err=>notice(err.message));
      }else{
        await live.refresh();
      }
      if(action==="bookmark"&&isInlineTagPhotos())ensureTagsCatalog(true);
      const error=failed[0]==="VERSION_CONFLICT"?"照片已变更，请重新选择":failed[0];
      if(!succeeded.length){notice(error||"操作未完成");return false;}
      if(inverse&&!meta.isUndo){
        undoStack.push({kind:action,rows:succeeded.map(r=>({...r})),inverse,inverseOptions});
        if(undoStack.length>50)undoStack.shift();
      }
      notice(label+(action==="bookmark"?"":" · "+succeeded.length+" 张")+(failed.length?"，"+failed.length+" 项未完成（"+error+"）":""),
        inverse&&!meta.isUndo?()=>undo():undefined);
      return !failed.length;
    }finally{writing=false;}
  }
  // A second press claims the mouse gesture before a reader is mounted.
  const doubleClickWindow=220;
  let previewTimer=0;
  const loadedSrcs=new Set();
  function rememberLoadedSrc(src){
    if(!src||loadedSrcs.has(src))return;
    if(loadedSrcs.size>=2000){const first=loadedSrcs.values().next().value;loadedSrcs.delete(first);}
    loadedSrcs.add(src);
  }
  function cancelPendingPreview(){clearTimeout(previewTimer);previewTimer=0;}
  const isGrid=()=>["photos","favorites","trash"].includes(state.page)||!!state.tag||state.include.length>0||state.exclude.length>0||(!!state.folder&&(!live||state.page==="folders"));
  function reshuffle(){if(live){state.randomSeed=HostLibrary.key();return;}randomRanks=new Map(photos.map(p=>[p.id,Math.random()]));}
  function inScope(p){
    return (state.page==="trash" ? state.trash.has(p.id):!state.trash.has(p.id)) &&
      (state.page!=="favorites"||state.favorites.has(p.id)) && (!state.folder||p.folder===state.folder) &&
      (!state.tag||p.tags.includes(state.tag));
  }
  function items(){
    if(live)return live.ensure(state,isGrid()).rows;
    const word=state.query.trim().toLocaleLowerCase();
    const rows=photos.filter(p=>inScope(p) && (!word||[p.title,p.folder,...p.tags].some(t=>t.toLocaleLowerCase().includes(word))));
    if(state.sort==="random")rows.sort((a,b)=>(randomRanks.get(a.id)||0)-(randomRanks.get(b.id)||0));
    if(state.sort==="fit"&&state.tag)rows.sort((a,b)=>a.tags.indexOf(state.tag)-b.tags.indexOf(state.tag));
    return rows;
  }
  function filters(){const {scopeFolder,include,exclude,categoryPath,savedTags,tagSort,tagDraft,randomSeed}=state;return {scopeFolder,include,exclude,categoryPath,savedTags,tagSort,tagDraft,randomSeed};}
  function navSnapshot(){return {...filters(),page:state.page,folder:state.folder,tag:state.tag,query:state.query,sort:state.sort,focused:state.focused,loaded:live?.current()?.rows.length||0,scroll:scroller.scrollTop,search:searchMorph.isOpen(),searchReturnScroll};}
  async function restore(s){
    Object.assign(state,{scopeFolder:s.scopeFolder,include:s.include,exclude:s.exclude,categoryPath:s.categoryPath,savedTags:s.savedTags,tagSort:s.tagSort||"count",tagDraft:s.tagDraft||{include:[],exclude:[]},randomSeed:s.randomSeed,page:s.page,folder:s.folder,tag:s.tag,query:s.query,sort:s.sort,focused:s.focused});
    $("find").value=s.query;searchReturnScroll=s.searchReturnScroll;
    state.selected.clear();state.selectMode=false;render();
    searchMorph.setOpen(s.search,{animate:false});
    const scope=live?.current();
    if(scope){
      while(scope===live.current() && !scope.done && !scope.error && scope.rows.length<Math.max(1,s.loaded))await live.next(scope);
      if(scope!==live.current())return false;
    }
    scroller.scrollTop=s.scroll;return true;
  }
  function newScreen(){
    cancelPendingPreview();closeQuickFilter();api.closeMenu?.();state.focused="";state.selected.clear();state.selectMode=false;selectingFrom="";
    state.query="";$("find").value="";searchReturnScroll=0;
    searchMorph.setOpen(false,{animate:false});
  }
  let dockDropAnim=null, viewPulseTimer=0;
  function clearViewPulse(el){
    if(!el)return;
    el.classList.remove("view-slide-left","view-slide-right","view-drill-in","view-drill-out","view-cards-in");
  }
  function pulseView(el, kind="view-drill-in"){
    if(!el||reduce())return;
    clearTimeout(viewPulseTimer);
    clearViewPulse(el);
    void el.offsetWidth;
    if(el.id==="section-body")el.classList.add("view-cards-in");
    el.classList.add(kind);
    el.addEventListener("animationend",()=>clearViewPulse(el),{once:true});
    viewPulseTimer=setTimeout(()=>clearViewPulse(el),650);
  }
  function travelDockDrop(fromBtn, toBtn){
    if(!fromBtn||!toBtn||fromBtn===toBtn||reduce())return;
    dockDropAnim?.cancel();
    const x1=fromBtn.offsetLeft, x2=toBtn.offsetLeft, w=toBtn.offsetWidth;
    const stretch=Math.min(1.24,1+Math.abs(x2-x1)/280);
    dockDrop.style.width=w+"px";
    dockDropAnim=dockDrop.animate([
      {opacity:.78,transform:`translateX(${x1}px) scaleX(1)`},
      {opacity:.92,transform:`translateX(${(x1+x2)/2}px) scaleX(${stretch})`,offset:.45},
      {opacity:0,transform:`translateX(${x2}px) scaleX(1)`}
    ],{duration:310,easing:"cubic-bezier(.22, 1, .36, 1)",fill:"forwards"});
    dockDropAnim.finished.catch(()=>{}).then(()=>{dockDrop.style.opacity="0";});
  }
  function root(page){
    const prevPage=state.page;
    const bareRoot=prevPage===page&&!path.length&&!state.folder&&!state.tag&&!state.scopeFolder&&!state.include.length&&!state.exclude.length&&!state.categoryPath.length&&!state.savedTags&&!state.query;
    if(bareRoot){
      if(scroller.scrollTop>0)scroller.scrollTo({top:0,behavior:reduce()?"auto":"smooth"});
      return;
    }
    const fromBtn=navEl.querySelector('[data-page="'+prevPage+'"]');
    tabStates.set(state.page,{snap:navSnapshot(),path:[...path]});
    newScreen();path.length=0;
    const saved=tabStates.get(page);
    const kind=(pageOrder[page]??0)>(pageOrder[prevPage]??0)?"view-slide-left":"view-slide-right";
    if(saved && page!==state.page){
      path.push(...saved.path);restore(saved.snap);
      pulseView(isGrid()?wall:$("section-body"),kind);
    } else {
      lastTagsCatalog=null;tagsCatalogFetchKey="";
      Object.assign(state,{page,folder:"",tag:"",scopeFolder:"",include:[],exclude:[],categoryPath:[],savedTags:false,tagSort:"count",tagDraft:{include:[],exclude:[]},randomSeed:"",sort:"latest"});
      render();scroller.scrollTop=0;
      pulseView(isGrid()?wall:$("section-body"),prevPage===page?"view-drill-out":kind);
    }
    const toBtn=navEl.querySelector('[data-page="'+state.page+'"]');
    travelDockDrop(fromBtn,toBtn);
  }
  function enter(key,value,reader){
    path.push({snap:navSnapshot(),reader});
    const folder=state.folder;newScreen();
    if(live && key==="folder")state.scopeFolder=value.id;
    state.folder=key==="folder"?(live?value.name:value):folder;
    state.tag=key==="tag"?(live?value.name:value):"";
    if(live)Object.assign(state,{include:key==="tag"?[value]:[],exclude:[]});
    state.sort=state.tag?"random":"latest";
    if(state.sort==="random")reshuffle();
    pendingWallAnim="view-drill-in";
    render();scroller.scrollTop=0;
    if(!isGrid())pulseView($("section-body"),"view-drill-in");
  }
  async function back(){
    if(!path.length){
      if(isInlineTagPhotos())exitInlineTagPhotos(true);
      return;
    }
    const previous=path.pop();if(!previous)return;
    pendingWallAnim="view-drill-out";
    newScreen();if(!(await restore(previous.snap)))return;
    if(previous.reader){const {photo,snapshot}=previous.reader;openViewer(photo,false,snapshot);}
    else if(!isGrid())pulseView($("section-body"),"view-drill-out");
  }
  function notice(text,undoFn){
    const box=$("flash");box.firstElementChild.textContent=text;
    box.getAnimations?.().forEach(a=>a.cancel());
    box.hidden=false;
    $("undo").hidden=!undoFn;clearTimeout(messageTimer);
    messageTimer=setTimeout(()=>{
      if(reduce()||!box.animate){box.hidden=true;return;}
      box.animate([{opacity:1,transform:"translate(-50%,0) scale(1)"},{opacity:0,transform:"translate(-50%,6px) scale(.96)"}],
        {duration:160,easing:"ease-in"}).finished.then(()=>{box.hidden=true;},()=>{box.hidden=true;});
    },undoFn?7200:2900);
  }
  const densityHud=document.createElement("div");
  densityHud.id="density-hud";
  densityHud.setAttribute("aria-hidden","true");
  densityHud.hidden=true;
  densityHud.innerHTML=albumIcon("grid",14)+"<span></span>";
  app.append(densityHud);
  let densityHudTimer=0;
  function showDensityHud(cols){
    densityHud.lastElementChild.textContent=cols+" 列";
    densityHud.getAnimations?.().forEach(a=>a.cancel());
    densityHud.hidden=false;
    clearTimeout(densityHudTimer);
    densityHudTimer=setTimeout(()=>{
      if(reduce()||!densityHud.animate){densityHud.hidden=true;return;}
      densityHud.animate([{opacity:1,transform:"translate(-50%,0) scale(1)"},{opacity:0,transform:"translate(-50%,4px) scale(.96)"}],
        {duration:150,easing:"ease-in"}).finished.then(()=>{densityHud.hidden=true;},()=>{densityHud.hidden=true;});
    },950);
  }
  function stepGridColumns(deltaCols,anchorId=""){
    const [min,max]=columnBounds();
    const current=columns();
    const next=Math.max(min,Math.min(max,current+deltaCols));
    if(next===current){showDensityHud(current);return;}
    sessionColumns=next;
    arrange(true,anchorId||state.focused);
    showDensityHud(next);
  }
  let densityWheelAcc=0, densityWheelReset=0;
  scroller.addEventListener("wheel",e=>{
    if(!(e.ctrlKey||e.metaKey)||e.altKey)return;
    if(!isGrid()||wall.hidden||document.querySelector("dialog[open]")||AlbumPopover.isOpen()||e.target.closest?.(".tag-qf-pop"))return;
    e.preventDefault();
    e.stopPropagation();
    let dy=e.deltaY;
    if(e.deltaMode===WheelEvent.DOM_DELTA_LINE)dy*=20;
    else if(e.deltaMode===WheelEvent.DOM_DELTA_PAGE)dy*=scroller.clientHeight*.4;
    if(!dy)return;
    if((densityWheelAcc>0&&dy<0)||(densityWheelAcc<0&&dy>0))densityWheelAcc=0;
    densityWheelAcc+=dy;
    clearTimeout(densityWheelReset);
    densityWheelReset=setTimeout(()=>{densityWheelAcc=0;},220);
    if(Math.abs(densityWheelAcc)<48)return;
    const stepDir=densityWheelAcc>0?1:-1;
    densityWheelAcc=0;
    const hit=document.elementFromPoint(e.clientX,e.clientY)?.closest(".tile")?.dataset.id||state.focused;
    stepGridColumns(stepDir,hit);
  },{passive:false});
  async function undo(){
    if(writing)return;
    if(live){
      const inTrash=state.page==="trash";
      let entry=null, targetRows=[];
      for(let i=undoStack.length-1;i>=0;i--){
        const cand=undoStack[i];
        if(inTrash&&cand.kind!=="trash"&&cand.kind!=="restore")continue;
        const alive=cand.rows.filter(r=>!purgedIds.has(r.id));
        if(!alive.length){undoStack.splice(i,1);continue;}
        undoStack.splice(i,1);
        entry=cand;targetRows=alive;
        break;
      }
      if(!entry){
        if(inTrash)notice("当前会话没有可撤回的回收站操作");
        return;
      }
      const fresh=[];
      for(const r of targetRows){
        try{
          const info=await HostLibrary.json("/v1/photos/"+encodeURIComponent(r.id));
          if(info&&typeof info.version==="number"){
            if(entry.inverse==="restore"&&!info.trashed)continue;
            if(entry.inverse==="trash"&&info.trashed)continue;
            fresh.push({...r,version:info.version});
          }
        }catch(err){
          if(err?.status===404)purgedIds.add(r.id);
        }
      }
      if(!fresh.length){
        if(inTrash)notice("对应图片已不在可撤回状态");
        return;
      }
      const undoLabel=entry.inverse==="restore"
        ?"已撤回并恢复到原文件夹"
        :entry.inverse==="trash"
          ?"已撤回并移回回收站"
          :"已撤销";
      await hostChange(entry.inverse,fresh,entry.inverseOptions,undoLabel,undefined,{},{isUndo:true});
      return;
    }
    const fn=undoStack.pop();
    if(!fn)return;
    fn();render();notice("已撤销");
  }
  function clearSelection(restoreFocus=false){
    const returnFocus=restoreFocus&&document.activeElement?.closest("#batch,#selection-actions");
    state.selected.clear();state.selectMode=false;selectingFrom="";selectionUI();
    if(returnFocus)(tiles.get(state.focused)||wall.firstElementChild||$("more")).focus({preventScroll:true});
  }
  function recycle(rows,remove=true){
    if(live)return hostChange(remove?"trash":"restore",rows,{},remove?"已移入回收站":"已恢复",remove?"restore":"trash");
    const ids=rows.map(p=>p.id).filter(id=>state.trash.has(id)!==remove);
    if(!ids.length)return;ids.forEach(id=>remove?state.trash.add(id):state.trash.delete(id));
    undoStack.push(()=>ids.forEach(id=>remove?state.trash.delete(id):state.trash.add(id)));
    clearSelection();render();notice((remove?"已移入回收站":"已恢复")+" · "+ids.length+" 张",()=>undo());
  }
  function favorite(rows){
    if(!rows.length)return;
    if(live){
      const value=!rows.every(p=>p.favorite);
      return hostChange("favorite",rows.filter(p=>p.favorite!==value),{value},value?"已收藏":"已取消收藏","favorite",{value:!value});
    }
    const saved=rows.map(p=>state.favorites.has(p.id));const add=!saved.every(Boolean);
    rows.forEach(p=>add?state.favorites.add(p.id):state.favorites.delete(p.id));
    undoStack.push(()=>rows.forEach((p,i)=>saved[i]?state.favorites.add(p.id):state.favorites.delete(p.id)));
    render();notice((add?"已收藏":"已取消收藏")+" · "+rows.length+" 张",()=>undo());
  }
  function selectionUI(){
    const mode=state.selectMode, trash=state.page==="trash";
    app.dataset.selecting=String(mode);
    dockLens.style.opacity="0";
    for(const [id,button] of tiles){
      if(mode)button.setAttribute("aria-pressed",String(state.selected.has(id)));
      else button.removeAttribute("aria-pressed");
      button.setAttribute("aria-label",(mode?"选择 ":"查看 ")+button.dataset.title);
      button.title=button.dataset.title+(mode?" · 单击增减选择":" · 单击查看，双击多选");
    }
    $("batch").hidden=$("selection-actions").hidden=$("selection-hint").hidden=!mode;
    $("commands").hidden=$("navigation").hidden=mode;
    const tagHeading=$("tag-heading"),pageLabel=$("page-label");
    const showTags=Boolean(live&&state.tag&&!isInlineTagPhotos()&&!mode);
    tagHeading.hidden=!showTags;
    pageLabel.hidden=showTags;
    if(showTags){
      tagHeading.textContent=AlbumSections.tagHeading(state.include,state.exclude);
      tagHeading.title="打开标签浏览 · "+state.tag;
    }else{
      pageLabel.textContent=mode?"已选 "+state.selected.size+" 张":(isInlineTagPhotos()?pages[state.page]:(state.tag||state.folder||pages[state.page]));
    }
    if(mode){
      const total=items().length, count=state.selected.size;
      $("select-range").textContent=count && count===total?"取消全选":"全选";
      $("select-range").disabled=!total;
      $("batch-fav").hidden=trash;
      $("batch-fav").lastElementChild.textContent=count && items().filter(p=>state.selected.has(p.id)).every(isFavorite)?"取消收藏":"收藏";
      $("batch-bin").lastElementChild.textContent=trash?"恢复照片":"移入回收站";
      const binIcon=trash?"back":"trash";
      if($("batch-bin").firstElementChild.dataset.icon!==binIcon){
        $("batch-bin").firstElementChild.dataset.icon=binIcon;
        $("batch-bin").firstElementChild.innerHTML=albumIcon(binIcon);
      }
      $("batch-bin").disabled=$("batch-fav").disabled=!count;
    }
    header?.update();
    syncWallScrollbar();
  }
  async function selectAll(toggle=false){
    cancelPendingPreview();
    const all=items();
    if(!all.length)return;
    const clear=toggle && all.every(p=>state.selected.has(p.id));
    state.selected.clear();
    if(!clear)all.forEach(p=>state.selected.add(p.id));
    selectingFrom=clear?"":all[0].id;
    state.selectMode=true;selectionUI();
    if(live && !clear && !live.current()?.done)notice("已选中当前已加载的 "+all.length+" 张照片");
  }
  function openViewer(photo,play=false,startState){
    cancelPendingPreview();
    closeQuickFilter();
    const list=items();
    const idx=photo?list.findIndex(p=>p.id===photo.id):list.findIndex(p=>p.id===state.focused);
    const entry=list[Math.max(0,idx)];if(!entry)return;
    const anchorId=startState?.entryId || entry.id;
    state.focused=anchorId;const before=scroller.scrollTop;
    api.closeMenu?.();
    const scope=live?.current();
    const origin=live?navSnapshot():null;
    let viewerFilterChanged=false;
    AlbumViewer.open({items:list,index:Math.max(0,idx),play,startState,sourceElement:tiles.get(anchorId),seconds:settings.seconds,
      onSeconds:value=>{settings.seconds=value;window.DesktopSettings?.savePreference("seconds",value);},
      loadDetails:live?(p,force)=>live.detail(p,force):undefined,
      loadMore:live?.readerPages(scope),
      reloadSequence:live?(current,signal)=>live.readerSequence(state,current,signal):undefined,
      hasSearchQuery:Boolean(state.query.trim()),
      onTagBookmark:live?async(p,record)=>{
        if(!record?.id)return false;
        return hostChange("bookmark",[record],{tag:record.id,value:!record.bookmarked},record.bookmarked?"已取消收藏标签":"已收藏标签");
      }:undefined,
      onTagEdit:live?async(p,input,action="tag_add")=>{
        const tag=p.tagRecords?.find(t=>t.name===input||t.id===input)?.id||input.trim();
        if(!tag)return false;
        return hostChange(action,[p],{tag},"已更新标签");
      }:undefined,
      activeFilter:live?{include:state.include,exclude:state.exclude}:undefined,
      countFilter:live?(inc,exc,signal)=>countTagFilter(inc,exc,signal):undefined,
      onApplyFilter:live?(inc,exc)=>{
        viewerFilterChanged=true;
        applyTagFilter(inc,exc);
      }:undefined,
      isFavorite,onFavorite:p=>favorite([p]),onTag:(tag,p,snapshot,record)=>enter("tag",live?(record||p.tagRecords?.find(t=>t.name===tag)||{id:tag,name:tag}):tag,{photo:p,snapshot}),
      onRecycle:p=>recycle([p],state.page!=="trash"),recycleLabel:state.page==="trash"?"恢复":"回收",
      onSystemRecycle:(live&&state.page==="trash")?p=>hostChange("system_recycle",[p],{confirmed:true},"已移至系统回收站"):undefined,
      onClose:async()=>{
        if(viewerFilterChanged){
          const sameTags=(a,b)=>a.length===b.length&&a.every((t,i)=>t.id===b[i].id);
          if(!sameTags(state.include,origin.include)||!sameTags(state.exclude,origin.exclude)){
            path.push({snap:origin});
            render();
            if(isInlineTagPhotos())scrollToInlineResults();
            if(lastInputKeyboard){
              const inlineBack=$("section-body").querySelector(".tag-inline-back");
              (inlineBack||($("tag-heading").hidden?$("more"):$("tag-heading"))).focus({preventScroll:true});
            }
            return;
          }
          if(!(await restore(origin)))return;
        }else render();
        scroller.scrollTop=before;
        const target=tiles.get(anchorId)||wall.children[Math.min(Math.max(idx,0),wall.children.length-1)];
        if(target){state.focused=target.dataset.id;if(lastInputKeyboard)target.focus({preventScroll:true});}
      }});
  }
  function select(photo,event){
    state.focused=photo.id;
    if(event.shiftKey && selectingFrom){
      const result=items(),a=result.findIndex(p=>p.id===selectingFrom),b=result.indexOf(photo);
      if(!event.ctrlKey && !event.metaKey)state.selected.clear();
      if(a>=0)result.slice(Math.min(a,b),Math.max(a,b)+1).forEach(p=>state.selected.add(p.id));
    } else {
      if(!event.ctrlKey && !event.metaKey && !state.selectMode)state.selected.clear();
      if(state.selected.has(photo.id))state.selected.delete(photo.id);else state.selected.add(photo.id);
      selectingFrom=photo.id;
    }
    state.selectMode=true;selectionUI();
  }
  function createTile(photo){
    const b=document.createElement("button");b.className="tile";b.dataset.id=photo.id;b.dataset.title=photo.title;
    b.photo=photo;
    const img=new Image();img.alt="";img.loading="lazy";img.decoding="async";img.draggable=false;
    const broken=document.createElement("span");broken.className="tile-broken";broken.setAttribute("aria-hidden","true");broken.innerHTML=albumIcon("photo",26);broken.hidden=true;
    img.addEventListener("error",()=>{img.hidden=true;img.classList.remove("is-loaded");broken.hidden=false;});
    img.addEventListener("load",()=>{img.hidden=false;img.classList.add("is-loaded");rememberLoadedSrc(img.getAttribute("src"));broken.hidden=true;});
    img.src=photo.src;
    if((img.complete&&img.naturalWidth>0)||loadedSrcs.has(photo.src))img.classList.add("is-loaded");
    const mark=document.createElement("span");mark.className="tile-mark";mark.setAttribute("aria-hidden","true");mark.innerHTML=albumIcon("check",14);b.append(img,broken,mark);
    b.addEventListener("click",e=>{
      photo=b.photo;
      cancelPendingPreview();
      if(e.detail>1){
        if(e.detail===2 && !state.selectMode)select(photo,e);
        return;
      }
      if(state.selectMode||e.ctrlKey||e.metaKey||e.shiftKey){select(photo,e);return;}
      if(e.detail===0){openViewer(photo);return;}
      previewTimer=setTimeout(()=>{
        previewTimer=0;
        if(b.isConnected && !state.selectMode && !$("viewer").open && !AlbumSettings.isOpen() && !AlbumPopover.isOpen())openViewer(photo);
      },doubleClickWindow);
    });
    b.addEventListener("contextmenu",e=>{photo=b.photo;state.focused=photo.id;api.context?.(e,photo);});
    b.addEventListener("keydown",e=>{
      photo=b.photo;
      if(e.key==="Enter"){e.preventDefault();openViewer(photo);return;}
      if(e.key===" "){e.preventDefault();if(!e.repeat)select(photo,e);return;}
      if(!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey&&(e.key==="ArrowDown"||e.key==="ArrowUp")){
        e.preventDefault();
        scrollWall(e.key==="ArrowDown"?1:-1,e.repeat);
        return;
      }
      const step={ArrowRight:1,ArrowLeft:-1}[e.key];if(!step)return;
      e.preventDefault();const list=items(),next=list[Math.max(0,Math.min(list.length-1,list.indexOf(photo)+step))];
      if(!next)return;
      state.focused=next.id;
      let target=tiles.get(next.id);
      if(!target){
        const box=layoutById.get(next.id);
        if(box){
          const top=wall.offsetTop+box.y;
          if(top<scroller.scrollTop || top+box.h>scroller.scrollTop+scroller.clientHeight){
            scroller.scrollTop=Math.max(0,top-scroller.clientHeight*0.35);
          }
          syncVisibleTiles();
          target=tiles.get(next.id);
        }
      }
      target?.focus();
    });
    return b;
  }
  function columnBounds(){
    const min=scroller.clientWidth>=330?2:1;
    const max=Math.max(min+2,Math.min(12,Math.floor((scroller.clientWidth-2*stylePx("--wall-inset")+6)/96)));
    return [min,max];
  }
  function columns(){
    const [min,max]=columnBounds();
    if(sessionColumns!==null)return Math.max(min,Math.min(max,sessionColumns));
    const target={standard:265,small:175,large:355}[state.density]||265;
    return Math.max(min,Math.min(Math.min(7,max),Math.floor((scroller.clientWidth-2*stylePx("--wall-inset")+6)/target)));
  }
  function stylePx(name){return parseFloat(getComputedStyle(app).getPropertyValue(name));}
  function reduce(){return settings.reduceMotion||matchMedia("(prefers-reduced-motion: reduce)").matches;}

  function resetVirtualWall(){
    wall.replaceChildren();
    tiles.clear();
    layoutKey="";
    layoutBoxes=[];
    layoutById.clear();
    layoutHeights=[];
    layoutWallHeight=0;
    layoutCount=0;
    wall.style.height="";
  }

  function visibleWallRows(){
    const bottom=scroller.scrollTop+scroller.clientHeight-wall.offsetTop+500;
    const firstBelow=layoutBoxes.findIndex(box=>box.y>=bottom);
    return firstBelow<0?layoutBoxes.length:firstBelow;
  }

  function computeLayout(visible, forceFull=false){
    const inset=stylePx("--wall-inset"),left=inset;
    const count=columns(),gap=scroller.clientWidth>750?6:4;
    const width=Math.max(20,(scroller.clientWidth-left-inset-(count-1)*gap)/count);
    const scopeId=live?(live.current()?.id||""):(state.page+"|"+state.sort+"|"+state.tag+"|"+state.folder+"|"+state.query);
    const nextKey=[scopeId,count,Math.round(width*10),gap,visible[0]?.id||""].join(":");
    const canAppend=!forceFull && nextKey===layoutKey && layoutCount<=visible.length &&
      (!layoutCount || layoutBoxes[layoutCount-1]?.id===visible[layoutCount-1]?.id);
    if(!canAppend){
      layoutKey=nextKey;
      layoutBoxes=[];
      layoutById.clear();
      layoutHeights=Array(count).fill(0);
      layoutCount=0;
    }
    const w=Math.round(width);
    for(let i=layoutCount;i<visible.length;i++){
      const p=visible[i];
      const h=Math.round(Math.min(width*1.85,Math.max(width*.55,width*p.h/p.w)));
      let col=0;
      for(let c=1;c<count;c++){if(layoutHeights[c]<layoutHeights[col])col=c;}
      const x=Math.round(left+col*(width+gap)),y=Math.round(layoutHeights[col]);
      layoutHeights[col]+=h+gap;
      const box={id:p.id,photo:p,x,y,w,h};
      layoutBoxes.push(box);
      layoutById.set(p.id,box);
    }
    layoutCount=visible.length;
    layoutWallHeight=layoutHeights.length?Math.max(...layoutHeights):0;
    wall.style.height=(layoutWallHeight+(visible.length?100:0))+"px";
  }

  function applyTileBox(b,box){
    b.style.cssText='left:'+box.x+'px;top:'+box.y+'px;width:'+box.w+'px;height:'+box.h+'px';
  }

  function syncTileState(b,p){
    b.photo=p;
    b.dataset.title=p.title;
    const im=b.firstElementChild;
    if(im.getAttribute("src")!==p.src){
      im.hidden=false;
      b.querySelector(".tile-broken").hidden=true;
      if(!loadedSrcs.has(p.src))im.classList.remove("is-loaded");
      im.src=p.src;
      if(im.complete&&im.naturalWidth>0)im.classList.add("is-loaded");
    }
    if(state.selectMode)b.setAttribute("aria-pressed",String(state.selected.has(p.id)));
    else b.removeAttribute("aria-pressed");
    b.setAttribute("aria-label",(state.selectMode?"选择 ":"查看 ")+p.title);
    b.title=p.title+(state.selectMode?" · 单击增减选择":" · 单击查看，双击多选");
  }

  function syncVisibleTiles(){
    if(!isGrid()||wall.hidden)return;
    const wallTop=wall.offsetTop;
    const viewTop=Math.max(0,scroller.scrollTop-wallTop);
    const viewBot=viewTop+scroller.clientHeight;
    const buffer=Math.max(900,scroller.clientHeight*1.5);
    const minY=Math.max(0,viewTop-buffer),maxY=viewBot+buffer;
    const want=new Map();
    for(const box of layoutBoxes){
      if((box.y+box.h>=minY && box.y<=maxY) || box.id===state.focused){
        want.set(box.id,box);
      }
    }
    for(const [id,b] of tiles){
      if(!want.has(id)){
        b.remove();
        tiles.delete(id);
      }
    }
    for(const [id,box] of want){
      let b=tiles.get(id);
      if(!b){
        b=createTile(box.photo);
        tiles.set(id,b);
        applyTileBox(b,box);
        syncTileState(b,box.photo);
        wall.append(b);
      }else{
        syncTileState(b,box.photo);
        applyTileBox(b,box);
      }
    }
  }

  // Each tile keeps its DOM identity when visible. Sample displayed boxes before resizing or relayouting.
  function arrange(animate=false,anchorId=""){
    if(!isGrid()||wall.hidden)return;
    const before=new Map();
    if(animate){
      for(const b of tiles.values())before.set(b,b.getBoundingClientRect());
    }
    let anchor=tiles.get(anchorId);
    const headerEdge=$("page-head").getBoundingClientRect().bottom;
    const visibleCheck=b=>{const r=b.getBoundingClientRect();return r.bottom>headerEdge+4 && r.top<app.clientHeight-4;};
    if(animate && (!anchor||!visibleCheck(anchor))){
      anchor=[...tiles.values()].find(visibleCheck);
    }
    const anchorBox=anchor?.getBoundingClientRect();
    computeLayout(items(),true);
    for(const b of tiles.values()){
      for(const animation of b.getAnimations())animation.cancel();
    }
    syncVisibleTiles();
    if(animate && scroller.scrollTop>0 && anchorBox && anchor && tiles.has(anchor.dataset.id)){
      scroller.scrollTop+=anchor.getBoundingClientRect().top-anchorBox.top;
      syncVisibleTiles();
    }
    if(animate && !reduce()){
      for(const b of tiles.values()){
        const a=before.get(b),z=b.getBoundingClientRect();if(!a||!a.width||!z.width)continue;
        if(Math.abs(a.left-z.left)+Math.abs(a.top-z.top)+Math.abs(a.width-z.width)<.3)continue;
        b.animate([{transform:'translate('+(a.left-z.left)+'px,'+(a.top-z.top)+'px) scale('+a.width/z.width+','+a.height/z.height+')'},{transform:'none'}],
          {duration:280,easing:"cubic-bezier(.22, 1, .36, 1)"});
      }
    }
    syncWallScrollbar();
  }
  function setSearch(open,restoreFocus=false){
    if(open && !searchMorph.isOpen())searchReturnScroll=scroller.scrollTop;
    searchMorph.setOpen(open);
    if(!open)$("find").value="";
    if(!open && state.query){
      state.query="";
      render();
      scroller.scrollTop=searchReturnScroll;
    }
    if(open)$("find").focus({preventScroll:true});
    else if(restoreFocus)$("search-btn").focus({preventScroll:true});
  }
  function renderActiveFilters(grid){
    const box=$("active-filters");
    const hasFolder=Boolean(state.scopeFolder||state.folder);
    const total=(hasFolder?1:0)+state.include.length+state.exclude.length;
    if(!grid||!total||isInlineTagPhotos()){box.replaceChildren();box.hidden=true;return false;}
    box.hidden=false;
    const existing=new Map();
    for(const el of [...box.children]){
      if(el.dataset.chipKey)existing.set(el.dataset.chipKey,el);
    }
    const nextNodes=[];
    const ensureChip=(key,text,cls,title,onClick)=>{
      let btn=existing.get(key);
      if(!btn){
        btn=document.createElement("button");btn.type="button";btn.dataset.chipKey=key;
        btn.innerHTML="<span></span>"+albumIcon("x",12);
      }
      btn.className="filter-chip"+(cls?" "+cls:"");
      btn.title=title;
      btn.firstElementChild.textContent=text;
      btn.onclick=()=>{
        if(reduce()){onClick();return;}
        btn.classList.add("is-leaving");
        setTimeout(onClick,110);
      };
      nextNodes.push(btn);
    };
    if(hasFolder){
      ensureChip("folder","文件夹 · "+(state.folder||"当前目录"),"","移除文件夹筛选",()=>{
        state.scopeFolder="";state.folder="";lastTagsCatalog=null;tagsCatalogFetchKey="";clearSelection();render({keepScroll:false});
      });
    }
    for(const t of state.include){
      ensureChip("inc:"+t.id,t.name,"","移除标签「"+t.name+"」",()=>{
        state.include=state.include.filter(x=>x.id!==t.id);syncTagHeading();clearSelection();pendingWallAnim="view-fade-in";render({keepScroll:false});
      });
    }
    for(const t of state.exclude){
      ensureChip("exc:"+t.id,"排除 "+t.name,"filter-chip-exclude","取消排除「"+t.name+"」",()=>{
        state.exclude=state.exclude.filter(x=>x.id!==t.id);syncTagHeading();clearSelection();pendingWallAnim="view-fade-in";render({keepScroll:false});
      });
    }
    if(live&&state.include.length===1&&!state.exclude.length){
      const tag=state.include[0];
      const key="star:"+tag.id;
      let star=existing.get(key);
      if(!star){
        star=document.createElement("button");star.type="button";star.className="filter-chip filter-chip-star";
        star.dataset.chipKey=key;
        star.innerHTML=albumIcon("star",13)+"<span></span>";
      }
      star.setAttribute("aria-pressed",String(Boolean(tag.bookmarked)));
      star.lastElementChild.textContent=tag.bookmarked?"已收藏标签":"收藏标签";
      star.onclick=()=>hostChange("bookmark",[tag],{tag:tag.id,value:!tag.bookmarked},tag.bookmarked?"已取消收藏标签":"已收藏标签");
      nextNodes.push(star);
    }
    if(total>1){
      let clear=existing.get("clear");
      if(!clear){
        clear=document.createElement("button");clear.type="button";clear.className="filter-clear";
        clear.dataset.chipKey="clear";clear.textContent="清除全部";
      }
      clear.onclick=()=>{state.scopeFolder="";state.folder="";lastTagsCatalog=null;tagsCatalogFetchKey="";state.include=[];state.exclude=[];syncTagHeading();clearSelection();render({keepScroll:false});};
      nextNodes.push(clear);
    }
    const sameOrder=box.children.length===nextNodes.length&&nextNodes.every((n,i)=>box.children[i]===n);
    if(!sameOrder)box.replaceChildren(...nextNodes);
    return true;
  }
  function render({keepScroll=true}={}){
    if(AlbumSettings.isOpen()){
      deferredRefresh=true;
      AlbumSettings.refresh(photos.filter(p=>!state.trash.has(p.id)));
      return;
    }
    if(!keepScroll)scroller.scrollTop=0;
    app.dataset.page=state.page;
    const grid=isGrid(),inlineTags=isInlineTagPhotos(),isTagsWs=(!grid&&state.page==="tags")||inlineTags;
    const scope=live?.ensure(state,grid),visible=grid?items():[],activePhotos=photos.filter(p=>!state.trash.has(p.id));
    if(isTagsWs)app.dataset.tagsWs="true";else delete app.dataset.tagsWs;
    if(inlineTags)app.dataset.tagsInlinePhotos="true";else delete app.dataset.tagsInlinePhotos;
    if(live&&!grid&&state.page==="tags"&&scope?.catalog)lastTagsCatalog=scope.catalog;
    if(inlineTags&&!lastTagsCatalog)ensureTagsCatalog();
    const activeTagCatalog=live&&(isTagsWs)?(scope?.catalog||lastTagsCatalog):scope?.catalog;
    const tagLoading=Boolean(live&&!grid&&state.page==="tags"&&!scope?.catalog&&scope?.loading);
    const hasFilters=renderActiveFilters(grid);
    $("nav-back").hidden=!(path.length||inlineTags);
    $("count").textContent=grid?(inlineTags?"":(hasFilters||!(state.tag&&state.folder)?"":state.folder+" · ")+fmtCount.format(visible.length)+" 张照片"):isTagsWs?"":state.page==="folders"?fmtCount.format(new Set(activePhotos.map(p=>p.folder)).size)+" 个文件夹":"";
    if(live){
      if(inlineTags){$("count").textContent="";$("count").title="";}
      else{
        const count=grid?(scope.done?fmtCount.format(visible.length)+" 张照片":visible.length?"已载入 "+fmtCount.format(visible.length)+" 张":""):activeTagCatalog?(isTagsWs?"":fmtCount.format(activeTagCatalog.items.length)+" 个文件夹"):"";
        if(hasFilters){$("count").textContent=count||"0 张照片";$("count").title="";}
        else{
          const tagNames=[...state.include.map(t=>t.name),...state.exclude.map(t=>"排除 "+t.name)];
          const range=[state.folder,...tagNames].filter(Boolean).join(" · ");
          $("count").textContent=[range,count].filter(Boolean).join(" · ");
          $("count").title=range;
        }
      }
    }
    $("sort").hidden=!grid||inlineTags||(live&&state.page==="trash");$("context").querySelector("i").hidden=$("sort").hidden;
    $("sort-name").textContent={latest:"最新导入",fit:"匹配度",random:"随机排序"}[state.sort]||"最新导入";
    $("play-btn").hidden=!grid||inlineTags||state.page==="trash"||!visible.length;
    $("navigation").querySelectorAll("[data-page]").forEach(b=>{if(b.dataset.page===state.page)b.setAttribute("aria-current","page");else b.removeAttribute("aria-current");});
    const section=$("section-body");wall.hidden=!grid;$("empty").hidden=true;section.hidden=grid&&!inlineTags;
    if(!grid||inlineTags){
      if(live&&activeTagCatalog){
        const inlinePreview=inlineTags?{
          include:state.include,
          exclude:state.exclude,
          sort:state.sort,
          count:visible.length,
          done:Boolean(scope?.done),
          loading:Boolean(scope?.loading),
          onBack:()=>exitInlineTagPhotos(true),
          onFilterAnchor:anchor=>chooseFilter("include",anchor),
          onSortAnchor:anchorBtn=>{
            const orders=[["latest","最新导入"],["random","随机排序"]];
            if(state.include.length)orders.unshift(["fit","匹配度"]);
            window.AlbumPopover?.open({
              anchor:anchorBtn,label:"排序",align:"end",
              items:orders.map(([value,label])=>({
                label,checked:state.sort===value,
                run:()=>{if(state.sort===value)return;state.sort=value;if(value==="random")reshuffle();pendingWallAnim="view-fade-in";render({keepScroll:true});}
              }))
            });
          },
          onBookmark:tag=>hostChange("bookmark",[tag],{tag:tag.id,value:!tag.bookmarked},tag.bookmarked?"已取消收藏标签":"已收藏标签"),
          onPlay:()=>{const list=items();if(list.length)openViewer(list[0],true);}
        }:null;
        AlbumSections.renderHost({element:section,page:state.page,catalog:activeTagCatalog,loading:tagLoading,query:state.query,
          path:state.categoryPath,saved:state.savedTags,sort:state.tagSort,viewMode:state.tagViewMode,folder:state.scopeFolder,draft:state.tagDraft,
          inlinePreview,
          countPhotos:(inc,exc,signal)=>countTagFilter(inc,exc,signal),
          onDraftChange:nextDraft=>{
            state.tagDraft=nextDraft;
            if(!AlbumSections.updateHostDraft?.(section,nextDraft))render();
          },
          onApplyTags:(inc,exc)=>openInlineTagFilter(inc,exc),
          onFolder:f=>enter("folder",f),onTag:t=>openInlineTagFilter([t],[]),
          onPath:(p,saved=false)=>{state.include=[];state.exclude=[];state.tag="";if(state.sort==="fit")state.sort="latest";clearSelection();state.categoryPath=p;state.savedTags=saved;render();},
          onSearchChange:(val,quiet=false)=>{state.query=val;$("find").value=val;if(!quiet){state.include=[];state.exclude=[];state.tag="";if(state.sort==="fit")state.sort="latest";clearSelection();render();}},
          onSortChange:nextSort=>{state.tagSort=nextSort;render();},
          onViewModeChange:nextMode=>{state.tagViewMode=nextMode;render();},
          onBookmark:t=>hostChange("bookmark",[t],{tag:t.id,value:!t.bookmarked},t.bookmarked?"已取消收藏标签":"已收藏标签"),
          onLoadMore:()=>live.loadMoreTags(scope),
          onClearSearch:()=>setSearch(false),onImport:openImportSettings});
      }else if(live&&!inlineTags){section.replaceChildren();}
      else if(!live){
        AlbumSections.render({element:section,page:state.page,photos:activePhotos,bookmarks,query:state.query,
          onTag:t=>enter("tag",t),onFolder:f=>enter("folder",f),onBookmark:t=>{if(bookmarks.has(t))bookmarks.delete(t);else bookmarks.add(t);render();},
          onClearSearch:()=>setSearch(false),onImport:()=>$("import-files").click()});
      }
    }
    if(grid){
      if(!inlineTags)section.replaceChildren();
      const staleLoading=Boolean(live&&scope?.loading&&!visible.length);
      if(staleLoading&&tiles.size>0){
        wall.classList.add("is-updating");
      }else if(staleLoading){
        resetVirtualWall();
        clearTimeout(wallLoadingTimer);
        wallLoadingTimer=setTimeout(()=>{
          const cur=live?.current();
          if(cur===scope&&cur.loading&&!cur.rows.length&&$("empty").hidden){
            const box=$("empty"),t=document.createElement("strong");box.replaceChildren(t);box.hidden=false;t.textContent="正在读取图库…";
          }
        },220);
      }else{
        clearTimeout(wallLoadingTimer);
        wall.classList.remove("is-updating");
        const scopeSwap=Boolean(live&&scope&&scope.id!==renderedWallScopeId);
        if(visible.length){
          computeLayout(visible,!keepScroll||scopeSwap);
          syncVisibleTiles();
          syncWallScrollbar();
          if(scopeSwap){
            renderedWallScopeId=scope.id;
            pulseView(wall,pendingWallAnim||"view-fade-in");
            pendingWallAnim="";
          }
        }else{
          resetVirtualWall();
          renderedWallScopeId=scope?.id||"";
          pendingWallAnim="";
          const box=$("empty");box.replaceChildren();const t=document.createElement("strong"),line=document.createElement("p");
          t.textContent=state.query?"没有匹配的照片":state.page==="trash"?"回收站是空的":state.page==="favorites"?"还没有收藏的照片":"这里还没有照片";
          line.textContent=state.query?"试试其他文件名或标签。":state.page==="favorites"?"看图时点按爱心，即可在这里找到它。":state.page==="trash"?"移入回收站的照片可以在这里恢复。":"在设置中选取图片，就能在这里浏览。";
          box.append(t,line);
          if(live&&!scope.loading&&!scope.error&&!state.query&&!state.include.length&&!state.exclude.length&&state.page==="photos"){
            line.textContent="导入文件夹后，照片会出现在这里。";
            const btn=document.createElement("button");btn.className="album-section-action";btn.textContent="打开导入设置";btn.onclick=openImportSettings;box.append(btn);
          }
          box.hidden=false;
        }
      }
    }else{
      clearTimeout(wallLoadingTimer);
      wall.classList.remove("is-updating");
      renderedWallScopeId="";
      pendingWallAnim="";
      resetVirtualWall();
      closeQuickFilter();
    }
    if(quickFilter?.isOpen() && grid){
      quickFilter.sync({include:state.include,exclude:state.exclude,countText:quickFilterCountText()});
    }
    if(live&&!(grid?visible.length:activeTagCatalog)&&scope.error){
      const box=$("empty"),t=document.createElement("strong");box.replaceChildren(t);box.hidden=false;
      t.textContent="暂时无法读取图库";
      const line=document.createElement("p");line.textContent=scope.error;box.append(line);
      const again=document.createElement("button");again.className="album-section-action";again.textContent="重新连接";again.onclick=refreshLibrary;box.append(again);
    }else if(live&&!grid&&!activeTagCatalog&&scope.loading){
      const box=$("empty"),t=document.createElement("strong");box.replaceChildren(t);box.hidden=false;
      t.textContent="正在读取图库…";
    }
    if(live && scope.error && grid && visible.length)notice("加载后续照片失败，可从浏览选项刷新");
    selectionUI();
  }
  function openImportSettings(){
    openSettings();$("settings-library-tab")?.click();
  }
  function openSettings(){
    cancelPendingPreview();
    closeQuickFilter();
    const trigger=$("settings-button");
    const picker=$("import-files");
    const bounds=scroller.getBoundingClientRect();
    const anchor=scroller.scrollTop>0 && document.elementFromPoint(bounds.left+bounds.width*.4,bounds.top+bounds.height*.45)?.closest(".tile");
    const anchorTop=anchor ? anchor.getBoundingClientRect().top : 0;
    api.closeMenu?.();
    AlbumSettings.open({
      trigger, photos:photos.filter(p=>!state.trash.has(p.id)), settings,
      onImport:()=>picker.click(),
      onSetting(key,value){
        settings[key]=value;
        window.DesktopSettings?.savePreference(key,value);
        if(key==="reduceMotion")document.documentElement.dataset.reduce=String(settings.reduceMotion);
        if(key==="density"&&["large","standard","small"].includes(value)){
          sessionColumns=null;
          if(state.density!==value){
            state.density=value;
            deferredRefresh=true;
          }
        }
      },
      onClosed(){
        document.body.append(picker);
        if(pendingLibraryRefresh){
          pendingLibraryRefresh=false;
          deferredRefresh=false;
          refreshLibrary();
        }else if(deferredRefresh){
          deferredRefresh=false;
          render();
          if(anchor?.isConnected)scroller.scrollTop+=anchor.getBoundingClientRect().top-anchorTop;
        }
      }
    });
    $("settings-modal").append(picker);
  }
  navEl.addEventListener("pointermove",event=>{
    const button=event.target.closest("#navigation > button[data-page]");
    if(!button||reduce()){dockLens.style.opacity="0";return;}
    const reveal=dockLens.style.opacity!=="1";
    if(reveal)dockLens.style.transition="none";
    dockLens.style.width=button.offsetWidth+"px";
    dockLens.style.transform=`translateX(${button.offsetLeft}px)`;
    if(reveal){void dockLens.offsetWidth;dockLens.style.transition="";}
    dockLens.style.opacity="1";
  },{passive:true});
  navEl.addEventListener("pointerleave",()=>{dockLens.style.opacity="0";});
  navEl.addEventListener("click",event=>{
    const button=event.target.closest("#navigation > button[data-page]");
    if(!button)return;
    if(event.detail>0)button.blur();
    const switched=button.dataset.page!==state.page||path.length>0;
    root(button.dataset.page);
    if(switched&&!reduce()){
      const current=navEl.querySelector('[data-page="'+state.page+'"]');
      if(current){
        current.classList.remove("dock-pop");
        void current.offsetWidth;
        current.classList.add("dock-pop");
        current.addEventListener("animationend",()=>current.classList.remove("dock-pop"),{once:true});
      }
    }
  });
  $("settings-button").onclick=e=>{if(e.detail>0)e.currentTarget.blur();openSettings();};
  document.addEventListener("pointerdown",cancelPendingPreview,true);
  document.addEventListener("keydown",cancelPendingPreview,true);
  scroller.addEventListener("scroll",cancelPendingPreview,{passive:true});
  if(live){
    const updateButton=document.createElement("button");
    updateButton.id="pending-library-update";updateButton.textContent="图库有更新";updateButton.hidden=true;
    $("context").append(updateButton);
    updateButton.onclick=()=>{updateButton.hidden=true;header?.update();clearSelection();refreshLibrary();};
    let polling=false;
    setInterval(async()=>{
      const scope=live.current();
      if(document.hidden||polling||writing||!scope||scope.loading||scope.restoring||document.querySelector("dialog[open]"))return;
      polling=true;
      try{
        const {revision}=await HostLibrary.json("/v1/revision");
        if(scope!==live.current())return;
        if(scope.error && scope.revision===undefined){await refreshLibrary();return;}
        updateButton.textContent="图库有更新";
        if(revision>scope.revision){
          if(scroller.scrollTop<5 && !state.selectMode && !AlbumPopover.isOpen())await refreshLibrary();
          else {updateButton.hidden=false;header?.update();}
        }else if(!updateButton.hidden){updateButton.hidden=true;header?.update();}
      }catch{
        updateButton.textContent="主机已断开 · 重新连接";updateButton.hidden=false;header?.update();
      }
      finally{polling=false;}
    },6000);
    scroller.addEventListener("scroll",()=>{
      if(isGrid() && !wall.hidden && !scrollSyncRaf){
        scrollSyncRaf=requestAnimationFrame(()=>{
          scrollSyncRaf=0;
          syncVisibleTiles();
        });
      }
      const scope=live.current();
      if(!AlbumSettings.isOpen()&&scope?.type==="photos"&&!scope.done&&!scope.error && scroller.scrollTop+scroller.clientHeight>scroller.scrollHeight-500)live.next(scope);
    },{passive:true});
    window.addEventListener("imtage-library-refresh",()=>{
      if(AlbumSettings.isOpen()){
        pendingLibraryRefresh=true;
        deferredRefresh=true;
        return;
      }
      refreshLibrary();
    });
  }
  window.addEventListener("blur",cancelPendingPreview);
  $("nav-back").onclick=back;
  $("tag-heading").onclick=e=>chooseFilter("include",e.currentTarget);
  document.addEventListener("keydown",event=>{
    if(event.key!=="Escape"||event.defaultPrevented||document.querySelector("dialog[open]")||AlbumSettings.isOpen()||AlbumPopover.isOpen()||event.target.matches("input,textarea"))return;
    if(quickFilter?.isOpen())closeQuickFilter();else if(state.selectMode)clearSelection(true);else if(searchMorph.isOpen())setSearch(false,true);else if(isInlineTagPhotos())exitInlineTagPhotos(true);else if(!isGrid()&&state.page==="tags"&&(state.tagDraft.include.length||state.tagDraft.exclude.length)){state.tagDraft={include:[],exclude:[]};if(!AlbumSections.updateHostDraft?.($("section-body"),state.tagDraft))render();}else if(path.length)back();
  });
  const api={state,render,items,isGrid,isFavorite,reshuffle,notice,undo,scrollWall,clearSelection,selectAll,favorite,recycle,refresh:refreshLibrary,refreshAndRescan,restore:rows=>recycle(rows,false),
    selectFilters:live?kind=>chooseFilter(kind):null,
    systemRecycle:live?p=>hostChange("system_recycle",[p],{confirmed:true},"已移至系统回收站"):null,
    customColumns:()=>sessionColumns,
    changeDensity(value){
      if(state.density===value&&sessionColumns===null)return;
      sessionColumns=null;
      state.density=value;
      settings.density=value;
      window.DesktopSettings?.savePreference("density",value);
      arrange(true,state.focused);
    },
    play:(photo,play=true)=>openViewer(photo,play),open:photo=>openViewer(photo),setSearch,searchOpen:()=>searchMorph.isOpen(),onSettings:openSettings};
  $("undo").onclick=undo;
  header=GlassHeader.mount();
  searchMorph=SearchMorph.mount($("commands"),{onToggle:setSearch});
  window.installAlbumActions(api);
  reshuffle();
  render();
  let wallWidth=scroller.clientWidth;
  new ResizeObserver(()=>{
    if(scroller.clientWidth!==wallWidth){
      wallWidth=scroller.clientWidth;
      arrange();
    }
  }).observe(scroller);
})();
