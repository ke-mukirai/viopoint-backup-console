(async () => {
  const cfg = window.VIOPOINT_BACKUP_CONFIG || {};
  const $ = (id) => document.getElementById(id);
  const labels = {overview:["Overview","A central place to protect and recover VioPoint school data."],backups:["Backup history","Review full-project and individual-school backup records."],schools:["School backups","Create and manage database backups for an individual school."],restore:["Restore centre","Preview a recovery before any database changes are made."]};
  let view = "overview";
  let schools = [];
  const defaultGridMain = document.querySelector(".grid-main").innerHTML;
  let accessToken = sessionStorage.getItem("vp_backup_access_token") || "";
  const toast = (message) => { const el=$("toast"); el.textContent=message; el.style.display="block"; setTimeout(()=>el.style.display="none",3600); };
  async function api(path, options={}) {
    if (!cfg.API_BASE_URL) throw new Error("The secure backup API has not been connected yet.");
    const response = await fetch(cfg.API_BASE_URL.replace(/\/$/,"")+path,{...options,headers:{"Content-Type":"application/json",...(accessToken?{Authorization:"Bearer "+accessToken}:{}),...(options.headers||{})}});
    if (response.status===401) { signOut(false); throw new Error("Your session has expired. Sign in again."); }
    if (!response.ok) { let detail="API request failed ("+response.status+")"; try { const j=await response.json(); detail=j.message||detail; } catch {} throw new Error(detail); }
    return response.status===204?null:response.json();
  }
  function showApp(user) {
    $("login-screen").hidden=true; $("app-shell").hidden=false;
    $("user-email").textContent=user?.email||"Platform administrator";
    loadSummary();
  }
  function signOut(show=true) {
    accessToken=""; sessionStorage.removeItem("vp_backup_access_token");
    $("app-shell").hidden=true; $("login-screen").hidden=false;
    if(show) $("login-error").textContent="You have signed out.";
  }
  async function signIn(email,password) {
    const url=(cfg.SUPABASE_URL||"").replace(/\/$/,"");
    const key=cfg.SUPABASE_PUBLISHABLE_KEY||"";
    if(!url||!key||key.startsWith("REPLACE_")) throw new Error("Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY in public/config.js first.");
    const res=await fetch(url+"/auth/v1/token?grant_type=password",{method:"POST",headers:{"Content-Type":"application/json",apikey:key},body:JSON.stringify({email,password})});
    const data=await res.json();
    if(!res.ok) throw new Error(data.msg||data.message||data.error_description||"Sign-in failed.");
    if(!data.access_token) throw new Error("Supabase did not return an access token.");
    accessToken=data.access_token; sessionStorage.setItem("vp_backup_access_token",accessToken);
    showApp(data.user);
  }
  function navigate(next) {
    view=next; $("crumb").textContent=labels[next][0]; $("page-title").textContent=labels[next][0]; $("page-sub").textContent=labels[next][1];
    document.querySelectorAll(".nav").forEach(b=>b.classList.toggle("active",b.dataset.view===next));
    renderView();
  }
  async function renderView() {
    if(view==="overview") return loadSummary();
    if(view==="backups") return loadBackups();
    if(view==="schools") return loadSchools();
    if(view==="restore") return renderRestore();
  }
  async function loadSummary(){
    if (!$("recent-rows")) document.querySelector(".grid-main").innerHTML = defaultGridMain;
    try {
      const s=await api("/summary");
      $("total-backups").textContent=s.totalBackups??"—"; $("last-backup").textContent=s.lastBackupStored||"None yet";
      $("school-count").textContent=s.schoolCount??"—"; $("storage-used").textContent=s.storageUsed||"—";
      const rows=await api("/backups?limit=6");
      $("recent-rows").innerHTML=rows.items?.length?rows.items.map(rowMarkup).join(""):'<tr><td colspan="4" class="empty">No backups recorded.</td></tr>';
    } catch(e){ $("recent-rows").innerHTML='<tr><td colspan="4" class="empty">API not connected. '+escapeHtml(e.message)+'</td></tr>'; }
  }
  function rowMarkup(b,withDelete=false){return `<tr><td><b>${escapeHtml(b.name||b.id)}</b></td><td>${escapeHtml(b.scope==="all"?"Full project":"School")}</td><td>${escapeHtml(b.createdAt||"—")}</td><td>${statusPill(b.status)}</td>${withDelete && b.status==="stored"?`<td><button class="text-btn" data-delete-backup="${escapeHtml(b.id)}">Delete</button></td>`:withDelete?"<td>—</td>":""}</tr>`;}
  function statusPill(s){const ok=s==="verified"||s==="success";return `<span class="pill ${ok?"blue":"amber"}">${escapeHtml(String(s||"unknown").toUpperCase())}</span>`;}
  async function loadBackups(){
    try{const r=await api("/backups");showTable("Backup history","Stored archives are SHA-256 checked. Restore verification is still pending.",["BACKUP","TYPE","DATE","STATUS","ACTION"],(r.items||[]).map(x=>rowMarkup(x,true)).join("")||'<tr><td colspan="5" class="empty">No backups found.</td></tr>');}
    catch(e){showTable("Backup history","Backup records could not be loaded.",["STATUS"],`<tr><td class="empty">${escapeHtml(e.message)}</td></tr>`);}
  }
  async function loadSchools(){
    try{const r=await api("/schools");schools=r.items||[];showTable("Schools","Choose a school to create a database-only backup.",["SCHOOL","LATEST BACKUP","ACTION"],schools.map(s=>`<tr><td><b>${escapeHtml(s.name)}</b></td><td>${escapeHtml(s.lastBackup||"No backup")}</td><td><button class="text-btn" data-school-backup="${escapeHtml(s.id)}">Create backup</button></td></tr>`).join(""));}
    catch(e){showTable("Schools","School list is loaded securely from VioPoint.",["STATUS"],`<tr><td class="empty">${escapeHtml(e.message)}</td></tr>`);}
  }
  function showTable(title,desc,headers,rows){
    const panel=document.querySelector(".grid-main"); panel.innerHTML=`<section class="panel" style="grid-column:1/-1"><div class="panel-head"><div><h2>${title}</h2><p>${desc}</p></div></div><div class="table-wrap"><table><thead><tr>${headers.map(h=>`<th>${h}</th>`).join("")}</tr></thead><tbody>${rows||'<tr><td class="empty">No records</td></tr>'}</tbody></table></div></section>`;
  }
  async function renderRestore(){
    try{const r=await api("/backups");const opts=(r.items||[]).filter(x=>x.status==="verified").map(x=>`<option value="${escapeHtml(x.id)}">${escapeHtml(x.name||x.id)} — ${escapeHtml(x.createdAt||"")}</option>`).join("");
      showTable("Verified backups","Select a verified backup to preview its recovery impact.",["BACKUP","SCOPE","DATE","ACTION"],(r.items||[]).filter(x=>x.status==="stored").map(x=>`<tr><td>${escapeHtml(x.name||x.id)}</td><td>${escapeHtml(x.scope)}</td><td>${escapeHtml(x.createdAt||"")}</td><td><button class="text-btn" data-preview="${escapeHtml(x.id)}">Preview restore</button></td></tr>`).join("")||'<tr><td colspan="4" class="empty">No verified backups available.</td></tr>');
    }catch(e){showTable("Restore centre","The API must be connected before restore previews are available.",["STATUS"],`<tr><td class="empty">${escapeHtml(e.message)}</td></tr>`);}
  }
  function escapeHtml(v){return String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
  function openModal(title,copy,body,action){
    $("modal-title").textContent=title;$("modal-copy").textContent=copy;$("modal-body").innerHTML=body;$("modal").hidden=false;
    $("modal-action").onclick=action;
  }
  function closeModal(){$("modal").hidden=true;}
  function newBackup(){
    openModal("Create database backup","Choose full-project or individual-school scope. This does not include Supabase Storage files.",`<div class="field"><label>Backup scope</label><select id="scope"><option value="all">Full project database</option><option value="school">One school</option></select></div><div class="field" id="school-field" hidden><label>School</label><select id="school-select"><option value="">Loading schools…</option></select></div>`,async()=>{
      const scope=$("scope").value,schoolId=$("school-select")?.value;
      if(scope==="school"&&!schoolId){toast("Select a school first.");return;}
      try{await api("/backups",{method:"POST",body:JSON.stringify(scope==="all"?{scope}:{scope,schoolId})});closeModal();toast("Backup job submitted. Verify its final status in history.");await renderView();}
      catch(e){toast(e.message);}
    });
    $("scope").onchange=async()=>{const show=$("scope").value==="school";$("school-field").hidden=!show;if(show){try{const r=await api("/schools");$("school-select").innerHTML=(r.items||[]).map(s=>`<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`).join("");}catch(e){$("school-select").innerHTML="<option value=''>API unavailable</option>";}}};
  }
  function confirmDeleteBackup(id){
    const phrase="DELETE BACKUP "+id;
    openModal("Delete backup permanently","This removes every S3 version for this backup. This cannot be undone. Type the exact confirmation phrase to continue.",`<div class="field"><label>Confirmation phrase</label><input id="delete-confirmation" autocomplete="off" placeholder="${escapeHtml(phrase)}"></div>`,async()=>{
      if($("delete-confirmation").value.trim()!==phrase){toast("The confirmation phrase does not match.");return;}
      try{await api("/backups/"+encodeURIComponent(id),{method:"DELETE",body:JSON.stringify({confirmation:phrase})});closeModal();toast("Backup deleted.");await loadBackups();}
      catch(e){toast(e.message);}
    });
    $("modal-action").textContent="Delete permanently";
  }
  async function previewRestore(id){
    openModal("Restore preview","Fetching the impact report. No data will be changed.",'<p>Loading restore preview…</p>',()=>closeModal());
    try{const r=await api("/restore/preview",{method:"POST",body:JSON.stringify({backupId:id})});$("modal-body").innerHTML=`<div class="notice"><div><b>Pre-restore review</b><p>${escapeHtml(r.summary||"Review affected records before proceeding.")}</p></div></div><pre style="white-space:pre-wrap;font-size:10px;color:#596579">${escapeHtml(JSON.stringify({checksumVerified:r.checksumVerified,restoreVerified:r.restoreVerified,tableCounts:r.tableCounts,limitations:r.limitations},null,2))}</pre>`;$("modal-action").textContent="Close";}
    catch(e){$("modal-body").textContent=e.message;$("modal-action").textContent="Close";}
  }
  document.addEventListener("click",e=>{
    const nav=e.target.closest("[data-view]");if(nav)navigate(nav.dataset.view);
    const go=e.target.closest("[data-go]");if(go)navigate(go.dataset.go);
    if(e.target.id==="new-backup")newBackup();
    const school=e.target.closest("[data-school-backup]");if(school){openModal("Create school backup","Submit a database-only backup for this school.",'<p>Confirm the school backup request.</p>',async()=>{try{await api("/backups",{method:"POST",body:JSON.stringify({scope:"school",schoolId:school.dataset.schoolBackup})});closeModal();toast("School backup job submitted.");}catch(err){toast(err.message);}});}
    const preview=e.target.closest("[data-preview]");if(preview)previewRestore(preview.dataset.preview);
    const del=e.target.closest("[data-delete-backup]");if(del)confirmDeleteBackup(del.dataset.deleteBackup);
  });
  $("refresh").onclick=()=>renderView();$("modal-close").onclick=closeModal;$("cancel").onclick=closeModal;
  $("logout").onclick=()=>signOut(true);
  $("login-form").addEventListener("submit",async e=>{
    e.preventDefault(); const button=$("login-submit"); button.disabled=true; button.textContent="Signing in…"; $("login-error").textContent="";
    try { await signIn($("login-email").value.trim(),$("login-password").value); $("login-password").value=""; }
    catch(err) { $("login-error").textContent=err.message; }
    finally { button.disabled=false; button.textContent="Sign in securely"; }
  });
  if(accessToken) {
    try { const r=await fetch((cfg.SUPABASE_URL||"").replace(/\/$/,"")+"/auth/v1/user",{headers:{apikey:cfg.SUPABASE_PUBLISHABLE_KEY,Authorization:"Bearer "+accessToken}}); if(r.ok) showApp(await r.json()); else signOut(false); }
    catch { signOut(false); }
  } else { $("login-screen").hidden=false; $("app-shell").hidden=true; }
})();