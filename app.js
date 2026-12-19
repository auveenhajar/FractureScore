// ===== Global state & helpers =====
const $ = (s) => document.querySelector(s);
let state = { cases: [], reviewers: [], queues: [], ratings: [] };
let role = "admin",
  scores = [null, null, null, null],
  zoom = [1, 1],
  bright = 100,
  contrast = 100,
  offsets = [
    [0, 0],
    [0, 0],
  ];
const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const uid = () => crypto.randomUUID();
const shuffle = (a) => {
  for (let i = a.length - 1; i > 0; i--) {
    let j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const done = (r) => state.ratings.filter((x) => x.reviewer === r).length;
const bar = (n, t) => `<div class=bar><i style="width:${t ? (100 * n) / t : 0}%"></i></div>`;
let expanded = new Set();
let scoringSession = false;
let panels = { uploadPanel: false, assignmentPanel: false };
const settings = () => ({ reviews: 3, days: 7, ...state.settings });
function togglePanel(id, btn) {
  panels[id] = !panels[id];
  document.getElementById(id).hidden = !panels[id];
  btn.setAttribute("aria-expanded", panels[id]);
}
const chevronSVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>`;
function render() {
  document.body.classList.remove("auth-screen");
  if (role === "admin") reviewNav(false);
  if (role === "login") return login();
  $("#headerLabel").textContent = role === "admin" ? "" : "Reviewer workspace";
  document.body.classList.toggle("surgeon", role !== "admin");
  if (role === "missing") {
    $("#app").innerHTML =
      "<div class=card><h2>Reviewer link not available on this device</h2><p>This prototype stores assignments on the browser where they were created. A shared backend is required for remote access.</p></div>";
    return;
  }
  role === "admin" ? admin() : reviewer();
}

// ===== Admin dashboard =====
function normalized(name) {
  return name
    .trim()
    .replace(/^dr\.?\s+/i, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}
function initials(name) {
  let parts = normalized(name).split(" ").filter(Boolean);
  return (
    parts.length > 1 ? parts[0][0] + parts.at(-1)[0] : parts[0]?.slice(0, 2) || "?"
  ).toUpperCase();
}
function toggleDetails(i) {
  expanded.has(i) ? expanded.delete(i) : expanded.add(i);
  admin();
}
function reviewerRows() {
  return (
    state.reviewers
      .map((r, i) => {
        let q = state.queues[i],
          ratings = state.ratings.filter((x) => x.reviewer === i),
          n = ratings.length,
          t = q.length,
          today = ratings.filter(
            (x) => new Date(x.time).toDateString() === new Date().toDateString(),
          ).length,
          valid = ratings.filter((x) => !x.scores.includes("NA")),
          avg = valid.length
            ? (
                valid.reduce((a, x) => a + x.scores.reduce((b, v) => b + v, 0), 0) / valid.length
              ).toFixed(1)
            : "—";
        return `<div class=reviewer-row><div class=row><div><span class=avatar>${esc(initials(r.name))}</span><b>${esc(r.name)}${r.active === false ? " (inactive)" : ""}</b></div><div class=reviewer-controls><small>${n} / ${t} · ${t ? Math.round((n / t) * 100) : 0}%</small><button class=chevron aria-label="${expanded.has(i) ? "Hide" : "View"} statistics" aria-expanded="${expanded.has(i)}" onclick="toggleDetails(${i})"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="transform:rotate(${expanded.has(i) ? 180 : 0}deg)"><path d="m6 9 6 6 6-6"/></svg></button></div></div>${bar(n, t)}${expanded.has(i) ? `<div class=reviewer-details><div class=statline><div><small>Completed</small><b>${n}</b></div><div><small>Remaining</small><b>${t - n}</b></div><div><small>Today</small><b>${today}</b></div><div><small>Mean mRUST (scorable)</small><b>${avg}</b></div><div><small>Unscorable ratings</small><b>${n - valid.length}</b></div></div><div class=actions><button onclick="resetKey(${i})">Reset access key</button><button onclick="copyLink(${i})">Copy App Link</button><a class="action" target="_blank" rel="noopener" href="${esc(reviewerLink(i))}">Open Surgeon App ↗</a><button class="danger" onclick="deleteReviewer(${i})">Deactivate Surgeon</button></div></div>` : ""}</div>`;
      })
      .join("") || "<div class=empty>No reviewers yet. Add your first surgeon below.</div>"
  );
}
function admin() {
  let total = state.queues.reduce((s, q) => s + q.length, 0);
  $("#app").innerHTML =
    `<div class=row><div><h2>Research Dashboard</h2><p class=muted>Manage cases and independent assessments.</p></div></div><div class=grid>${[
      ["Radiograph pairs", state.cases.length],
      ["Completed ratings", state.ratings.length],
      ["Overall completion", total ? Math.round((100 * state.ratings.length) / total) + "%" : "0%"],
    ]
      .map(([k, v]) => `<div class=card><small>${k}</small><div class=metric>${v}</div></div>`)
      .join(
        "",
      )}</div><div class=card><h3>Reviewer progress</h3>${reviewerRows()}<form class=add-reviewer onsubmit="event.preventDefault();addReviewer()"><input id=reviewerName type=text maxlength=100 placeholder="e.g. Dr. Smith" aria-label="Surgeon name" required><button class=primary type=submit>+ Add surgeon</button></form></div><div class=card><button class=upload-toggle onclick="togglePanel('uploadPanel',this)" aria-expanded=${panels.uploadPanel}>Upload Radiograph Pairs ${chevronSVG}</button><div class=panelbody id=uploadPanel ${panels.uploadPanel ? "" : "hidden"}><label><b>Case ID</b></label><input id=caseName type=text placeholder="e.g. Case 001"><div class=grid style="margin:16px 0">${["ap", "lat"].map((v) => `<div class=dropzone tabindex=0 role=button aria-label="Choose ${v === "ap" ? "AP" : "lateral"} image" onclick="document.getElementById('file-${v}').click()" onkeydown="if(event.key==='Enter')this.click()" ondragover="event.preventDefault();this.classList.add('over')" ondragleave="this.classList.remove('over')" ondrop="event.preventDefault();this.classList.remove('over');pick('${v}',event.dataTransfer.files[0])"><div id=preview-${v}><b>${v === "ap" ? "AP" : "Lateral"}</b><p class=muted>Drop image or click to browse</p></div></div><input hidden type=file id=file-${v} accept="image/png,image/jpeg,image/webp" onchange="pick('${v}',this.files[0])">`).join("")}</div><button class=primary onclick=uploadPair()>Import pair</button> <button onclick=demo()>Load 6 synthetic demo cases</button><p id=uploadstatus></p></div></div><div class=card><button class=upload-toggle onclick="togglePanel('assignmentPanel',this)" aria-expanded=${panels.assignmentPanel}>Reviewer Assignments ${chevronSVG}</button><div class=panelbody id=assignmentPanel ${panels.assignmentPanel ? "" : "hidden"}><p class=muted>Each surgeon receives independently randomized, blinded assessments. Completed ratings are always retained.</p><div class=settings-grid>${[
      ["reviewCount", "Reviews per case", settings().reviews, 1, 20],
      ["repeatDays", "Minimum elapsed days between repeats", settings().days, 7, 365],
    ]
      .map(
        ([id, label, val, min, max]) =>
          `<div><label for=${id}>${label}</label><div class=stepper><button onclick="document.getElementById('${id}').stepDown()" aria-label="Decrease ${label}">−</button><input id=${id} type=number min=${min} max=${max} value=${val}><button onclick="document.getElementById('${id}').stepUp()" aria-label="Increase ${label}">+</button></div></div>`,
      )
      .join(
        "",
      )}</div><button class=primary onclick=applySettings()>Save assignment settings</button><p class=muted style="margin:12px 0 0">New cases and surgeons are assigned automatically. Pending assignments may be cancelled; completed ratings are retained.</p></div></div><div class=card><div class="row"><h3>Case inventory</h3><button class="danger inventory-action" id=bulkDelete disabled onclick="deleteSelected()">Delete selected (0)</button></div><div style="overflow:auto"><table><tr><th><input type=checkbox aria-label="Select all cases" id=selectAll onchange="selectAllCases(this.checked)"></th><th><button class=sort-case onclick="caseAscending=!caseAscending;admin()">Case ID ${caseAscending ? "↑" : "↓"}</button></th><th>AP</th><th>Lateral</th><th>Total ratings</th><th>Completed by round</th><th>Actions</th></tr>${sortedCases()
      .map(
        (c) =>
          `<tr><td><input class=case-check type=checkbox aria-label="Select ${esc(c.name)}" ${selectedCases.has(c.id) ? "checked" : ""} onchange="selectCase(${state.cases.indexOf(c)},this.checked)"></td><td>${esc(c.name)}</td><td>Ready</td><td>Ready</td>${caseProgress(c)}<td><button class="danger" onclick="deleteCase(${state.cases.indexOf(c)})">Delete pair</button></td></tr>`,
      )
      .join(
        "",
      )}</table></div><div class=inventory-footer><button class="primary inventory-action" onclick=exportCSV()>${downloadIcon} Download research data</button><button class=inventory-action onclick="runTask(refresh)">${refreshIcon} Refresh dashboard</button></div></div>`;
  updateSelection();
}
function read(f) {
  return new Promise((res, rej) => {
    let r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(f);
  });
}
let pending = {};
async function pick(v, f) {
  if (!f || !["image/png", "image/jpeg", "image/webp"].includes(f.type))
    return alert("Choose a PNG, JPEG or WebP image.");
  pending[v] = await read(f);
  let el = document.getElementById("preview-" + v);
  el.innerHTML = '<img alt="Selected image" src="' + pending[v] + '"><p>' + esc(f.name) + "</p>";
}
function caseProgress(c) {
  let counts = state.reviewers.map(
      (r, i) => state.ratings.filter((x) => x.reviewer === i && x.caseId === c.id).length,
    ),
    n = counts.length,
    k = settings().reviews,
    target = counts.reduce((a, b) => a + Math.max(k, b), 0);
  return `<td class=pass><b>${counts.reduce((a, b) => a + b, 0)} / ${target}</b></td><td class=pass>${Array.from({ length: Math.max(k, ...counts) }, (_, i) => counts.filter((x) => x > i).length + "/" + n).join(" · ")}</td>`;
}
function demoImage(i, v) {
  let svg = `<svg xmlns='http://www.w3.org/2000/svg' width='360' height='520'><rect width='360' height='520' fill='#111820'/><g fill='none' stroke='#b9c2c8' stroke-width='12' opacity='.8'><path d='M125 40 Q100 80 125 120 L143 235 L${145 + i} 250 M${150 + i} 270 L151 400 Q120 450 135 480'/><path d='M220 40 Q245 80 220 120 L200 235 L${195 - i} 250 M${205 - i} 270 L199 400 Q230 450 215 480'/></g><path d='M175 75 L175 450' stroke='#e3e7eb' stroke-width='8'/><ellipse cx='175' cy='260' rx='${28 + i * 5}' ry='35' fill='#aab7bf' opacity='.25'/><text x='180' y='505' text-anchor='middle' fill='white' font-size='13'>SYNTHETIC • ${v}</text></svg>`;
  return "data:image/svg+xml;base64," + btoa(unescape(encodeURIComponent(svg)));
}
function resetView() {
  zoom = [1, 1];
  bright = 100;
  contrast = 100;
  offsets = [
    [0, 0],
    [0, 0],
  ];
}
function streakInfo(r) {
  let dates = new Set(
      state.ratings.filter((x) => x.reviewer === r).map((x) => new Date(x.time).toDateString()),
    ),
    d = previewDate(),
    today = dates.has(d.toDateString());
  if (!today) d.setDate(d.getDate() - 1);
  let n = 0;
  while (dates.has(d.toDateString())) {
    n++;
    d.setDate(d.getDate() - 1);
  }
  return n;
}
function fireArt(n) {
  const flame = `<path class=flame fill="#f28a32" d="M50 8C61 31 83 40 77 62C74 80 62 83 50 83C29 83 17 67 25 49C30 38 39 33 40 21C47 26 49 34 49 39C56 27 53 17 50 8Z"/><path class="flame inner" fill="#ffd064" d="M51 40C53 53 66 57 65 69C64 79 57 83 49 83C38 83 32 74 36 65C40 58 47 52 51 40Z"/>`;
  const embers = `<g fill="#8b9ba5"><circle class=ember cx="38" cy="72" r="3"/><circle class=ember cx="52" cy="68" r="2"/><circle class=ember cx="63" cy="75" r="3"/></g><path d="M31 78Q50 66 69 78" stroke="#444e55" stroke-width="6" fill="none"/>`;
  return `<svg class=fireart viewBox="0 0 100 100" aria-hidden=true><ellipse cx="50" cy="85" rx="35" ry="7" fill="#dce5eb"/><path d="M24 79L73 91M76 79L27 91" stroke="#75564a" stroke-width="9" stroke-linecap="round"/>${n ? flame : embers}</svg>`;
}

// ===== Reviewer app: tabs, art, home =====
let reviewerTab = "home",
  previewOffset = 0;
function previewDate() {
  let d = new Date();
  d.setDate(d.getDate() + previewOffset);
  return d;
}
function changePreview(n) {
  previewOffset += n;
  reviewer();
}
function showTab(t) {
  if (busy) return;
  if (reviewerTab === "developer" && t !== "developer") {
    developerUnlocked = false;
    developerAttempt++;
  }
  if (t === "profile" && reviewerTab !== "profile")
    avatarScene = (avatarScene + 1 + Math.floor(Math.random() * 4)) % 5;
  reviewerTab = t;
  scoringSession = false;
  reviewer();
  window.scrollTo(0, 0);
}
function reviewNav(show) {
  let nav = $("#reviewNav");
  nav.hidden = !show;
  if (!show) return;
  let icons = {
    home: '<path d="m3 10 9-7 9 7v10H3z M9 20v-7h6v7"/>',
    progress: '<path d="M4 20V10m8 10V4m8 16v-7"/>',
    profile: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>',
  };
  nav.innerHTML = ["home", "progress", "profile"]
    .map(
      (t, i) =>
        `<button class="${reviewerTab === t ? "active" : ""}" onclick="showTab('${t}')"><svg viewBox="0 0 24 24">${icons[t]}</svg>${["Home", "Progress", "Profile"][i]}</button>`,
    )
    .join("");
}
function statArt(kind) {
  return `<svg class=stat-art viewBox="0 0 80 80"><rect x="12" y="15" width="56" height="54" rx="12" fill="#dceeed"/><g stroke="#147f80" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round">${kind === "calendar" ? '<rect x="23" y="26" width="34" height="31" rx="4"/><path d="M23 35h34M31 22v8m18-8v8"/><path class=art-check d="m32 45 6 6 11-12"/>' : '<rect x="25" y="23" width="30" height="37" rx="4"/><path d="M33 23v-4h14v4M32 34h16"/><path class=art-check d="m32 45 6 6 11-12"/>'}</g></svg>`;
}
let avatarScene = 0,
  developerUnlocked = false;
const sceneNames = ["On duty", "Power tools", "Fresh glasses", "Mallet time", "Coffee break"];
function cycleAvatar() {
  avatarScene = (avatarScene + 1) % 5;
  $("#avatarButton").innerHTML = surgeonArt();
}
function originalSurgeonArt() {
  let props = [
    "",
    `<g class="drill-prop"><path d="M69 87h25v12H69z" fill="#526d80"/><path d="M76 98h9v13h-9z" fill="#526d80"/><path d="M94 93h18" stroke="#173b59" stroke-width="3"/><circle cx="72" cy="102" r="7" fill="#edc2a2"/><path class="tool-spark" d="M113 86v-5m2 13h4m-6 5 3 4" stroke="#d69a38" stroke-width="2"/></g>`,
    `<g class="glasses-prop" fill="#e7f5fa" fill-opacity=".55" stroke="#365b70" stroke-width="2"><rect x="35" y="46" width="23" height="17" rx="5"/><rect x="62" y="46" width="23" height="17" rx="5"/><path d="M58 51h4"/><g class="splatter" fill="#a83e45" stroke="none"><circle cx="42" cy="51" r="3"/><circle cx="74" cy="55" r="4"/><circle cx="80" cy="49" r="2"/></g></g><g class="relief" fill="#779ca4"><text x="87" y="35" font-size="9">Phew!</text></g>`,
    `<g class="mallet-prop"><path d="M85 62v42" stroke="#987653" stroke-width="7" stroke-linecap="round"/><rect x="69" y="54" width="32" height="14" rx="4" fill="#607782"/><circle cx="85" cy="99" r="7" fill="#edc2a2"/></g>`,
    `<g class="coffee-prop"><path d="M76 83h20l-3 22H79z" fill="#fff" stroke="#9ab6be"/><path d="M75 83h22v5H75z" fill="#173b59"/><path d="M84 79q-5-5 0-9m7 9q-5-5 0-9" fill="none" stroke="#9ab6be" stroke-width="2"/><circle cx="76" cy="96" r="6" fill="#edc2a2"/></g>`,
  ];
  return `<svg class="surgeon-art scene-${avatarScene}" viewBox="0 0 120 120"><rect x="2" y="2" width="116" height="116" rx="24" fill="#e1f1f1"/><path d="M18 113Q20 84 60 84T102 113" fill="#147f80"/><rect x="49" y="75" width="22" height="22" rx="8" fill="#d6a481"/><ellipse cx="60" cy="54" rx="29" ry="34" fill="#edc2a2"/><path d="M30 45Q22 12 60 12T90 45Q60 35 30 45" fill="#258c92"/><path d="M32 62L88 62 82 83Q60 98 38 83Z" fill="#f6fbfc" stroke="#a8c8ce"/><path d="M38 70h44m-40 7h36" stroke="#a8c8ce"/><g class=surgeon-eyes fill="#173b59"><ellipse cx="48" cy="53" rx="3" ry="4"/><ellipse cx="72" cy="53" rx="3" ry="4"/></g>${props[avatarScene] || ""}</svg>`;
}
function surgeonArt() {
  if (avatarScene === 0) return originalSurgeonArt();
  const scene = avatarScene,
    dur = scene === 1 || scene === 3 ? "4s" : "7s";
  const anim = (attr, values, times) =>
    `<animate attributeName="${attr}" values="${values.join(";")}" keyTimes="${times.join(";")}" dur="${dur}" repeatCount="indefinite"/>`;
  const move = (points, times) =>
    `<animateTransform attributeName="transform" type="translate" values="${points.map((p) => p.join(" ")).join(";")}" keyTimes="${times.join(";")}" dur="${dur}" repeatCount="indefinite"/>`;
  // Fixed shoulder, articulated elbow and wrist; the prop and hand share the wrist trajectory.
  function limb(side, poses, times, prop = "") {
    const shoulder = side === 1 ? [87, 91] : [33, 91];
    const upper = poses.map(([ex, ey]) => `M${shoulder.join(" ")} L${ex} ${ey}`);
    const lower = poses.map(([ex, ey, x, y]) => `M${ex} ${ey} L${x} ${y}`);
    const wrists = poses.map((p) => p.slice(2));
    return `<g transform="translate(${wrists[0].join(" ")})">${move(wrists, times)}${prop}<ellipse rx="5.5" ry="6" fill="#edc2a2"/></g>`;
  }
  let base = originalSurgeonArt(),
    body = base.slice(
      base.indexOf('<path d="M18 113'),
      base.indexOf(
        '<g class="' +
          ["", "drill-prop", "glasses-prop", "mallet-prop", "coffee-prop"][scene] +
          '"',
      ),
    );
  let mask = "";
  if (scene === 4) {
    let start = body.indexOf('<path d="M32 62'),
      end = body.indexOf("<g class=surgeon-eyes");
    mask = body.slice(start, end);
    body = body.slice(0, start) + body.slice(end);
    body += '<path d="M54 72q6 4 12 0" stroke="#965f49" stroke-width="2" fill="none"/>';
  }
  let extra = "";
  if (scene === 1 || scene === 3) {
    let t =
      scene === 1 ? [0, 0.2, 0.35, 0.8, 0.95, 1] : [0, 0.2, 0.3, 0.45, 0.55, 0.7, 0.8, 0.95, 1];
    let rest = [97, 105, 94, 103],
      up = [99, 82, 96, 57],
      down = [98, 106, 76, 111];
    let poses =
      scene === 1
        ? [rest, up, down, down, rest, rest]
        : [rest, up, down, up, down, up, down, rest, rest];
    let angles = scene === 1 ? [0, 0, 95, 95, 0, 0] : [0, 0, 105, 0, 105, 0, 105, 0, 0];
    let prop =
      scene === 1
        ? '<rect x="-13" y="-22" width="25" height="13" rx="3" fill="#526d80"/><rect x="-6" y="-11" width="9" height="16" rx="2" fill="#526d80"/><path d="M12 -16h14" stroke="#173b59" stroke-width="3"/>'
        : '<path d="M0 4V-30" stroke="#987653" stroke-width="5" stroke-linecap="round"/><rect x="-13" y="-34" width="26" height="12" rx="3" fill="#607782"/>';
    extra = limb(
      1,
      poses,
      t,
      `<g><animateTransform attributeName="transform" type="rotate" values="${angles.join(";")}" keyTimes="${t.join(";")}" dur="${dur}" repeatCount="indefinite"/>${prop}</g>`,
    );
  }
  if (scene === 2) {
    let t = [0, 0.22, 0.34, 0.48, 0.55, 0.65, 0.75, 1],
      rest = [98, 105, 96, 110],
      grab = [100, 76, 85, 53],
      low = [99, 104, 85, 107];
    extra = limb(1, [rest, rest, grab, low, low, grab, rest, rest], t);
    let gtimes = [0, 0.34, 0.48, 0.55, 0.65, 1];
    let gp = [
      [0, 0],
      [0, 0],
      [0, 54],
      [0, 54],
      [0, 0],
      [0, 0],
    ];
    let glasses = `<g fill="#e7f5fa" fill-opacity=".55" stroke="#365b70" stroke-width="2"><rect x="35" y="46" width="23" height="17" rx="5"/><rect x="62" y="46" width="23" height="17" rx="5"/><path d="M58 51h4"/>`;
    extra = `${glasses}${move(gp, gtimes)}<g fill="#a83e45" stroke="none" opacity="0">${anim("opacity", [0, 0, 1, 1, 0, 0], [0, 0.12, 0.15, 0.49, 0.55, 1])}<path d="M42 48l3 3 5-1-2 4 2 4-5-1-4 3-1-5-4-2zM72 48l4 4 5-2-1 5 3 3-6 1-3 3-2-5-5-3z"/></g></g><g fill="#a83e45" opacity="0">${anim("opacity", [0, 0, 1, 0, 0], [0, 0.1, 0.13, 0.16, 1])}${move(
      [
        [20, 40],
        [20, 40],
        [0, 0],
        [0, 0],
        [0, 0],
      ],
      [0, 0.1, 0.13, 0.16, 1],
    )}<circle cx="44" cy="53" r="3"/><circle cx="75" cy="54" r="3"/><circle cx="81" cy="48" r="1.5"/></g>${extra}`;
  }
  if (scene === 4) {
    let t = [0, 0.12, 0.25, 0.35, 0.55, 0.65, 0.78, 0.9, 1],
      l = [22, 105, 26, 110],
      g = [20, 77, 33, 66],
      d = [24, 104, 33, 93],
      r = [98, 105, 94, 110],
      sip = [96, 92, 70, 87];
    extra =
      `<g>${move(
        [
          [0, 0],
          [0, 0],
          [0, 27],
          [0, 27],
          [0, 27],
          [0, 27],
          [0, 0],
          [0, 0],
          [0, 0],
        ],
        t,
      )}${mask}</g>` +
      limb(-1, [l, g, d, l, l, d, g, l, l], t) +
      limb(
        1,
        [r, r, r, sip, sip, r, r, r, r],
        t,
        '<path d="M-12 -15h20l-3 22h-14z" fill="white" stroke="#9ab6be"/><path d="M-13 -16h22v4h-22z" fill="#173b59"/>',
      );
  }
  return `<svg class="surgeon-art articulated scene-${scene}" viewBox="0 0 120 120"><defs><clipPath id="avatarClip"><rect x="2" y="2" width="116" height="116" rx="24"/></clipPath></defs><rect x="2" y="2" width="116" height="116" rx="24" fill="#e1f1f1"/><g clip-path="url(#avatarClip)"><g transform="translate(5 4) scale(.92)"><g class="articulated-body">${body}${extra}</g></g></g></svg>`;
}
let developerAttempt = 0;
function developerPage() {
  reviewerTab = "developer";
  reviewNav(false);
  window.scrollTo(0, 0);
  $("#app").innerHTML =
    `<button class=workspace-action onclick="showTab('profile')">← Back to profile</button><div class="card dev-panel"><div class=dev-icon>⌘</div><small class=dev-kicker>ADMINISTRATOR ACCESS</small><h2>Developer tools</h2>${developerUnlocked ? `<p class=muted>Preview streak display only. Server dates and scoring are unchanged.</p><div class=dev-date><small>SIMULATED DATE</small><h3>${previewDate().toDateString()}</h3><span>${previewOffset === 0 ? "Actual date" : (previewOffset > 0 ? "+" : "") + previewOffset + " days from today"}</span></div><div class=dev-step><button onclick="previewOffset--;developerPage()">−1 day</button><button onclick="previewOffset++;developerPage()">+1 day</button></div><form id=devJump onsubmit="event.preventDefault();let n=Number(this.elements.days.value);if(Number.isSafeInteger(n)&&Math.abs(previewOffset+n)<=36500){previewOffset+=n;developerPage()}"><label>Jump forward (days)<input name=days type=number inputmode=numeric min=1 max=36500 step=1 required placeholder="e.g. 7"></label><button class="primary auth-button">Apply date change →</button></form><button class=dev-reset onclick="previewOffset=0;developerPage()">Reset to actual date</button>` : `<p class=muted>Sign in with your administrator account to unlock the preview controls.</p><form id=devForm><label>Administrator email<input id=devEmail type=email autocomplete=username required></label><label>Password<input id=devPassword type=password autocomplete=current-password required></label><button class="primary auth-button">Unlock tools →</button></form><p id=devError role=alert></p>`}</div>`;
  if (!developerUnlocked) $("#devForm").onsubmit = unlockDeveloper;
}
async function unlockDeveloper(e) {
  e.preventDefault();
  let attempt = ++developerAttempt;
  let email = $("#devEmail").value.trim(),
    password = $("#devPassword").value;
  document.activeElement.blur();
  let btn = e.target.querySelector("button");
  btn.disabled = true;
  let verifier = window.supabase.createClient(
    "https://dwyovrzynqzkheimeygm.supabase.co",
    "sb_publishable_o7wug711RW5oiah4WVef0w_qQgmgKBQ",
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
        storageKey: "fracturescore-dev-verification",
      },
    },
  );
  try {
    let data = check(await verifier.auth.signInWithPassword({ email, password }));
    let p = check(
      await verifier.from("profiles").select("role,active").eq("id", data.user.id).single(),
    );
    if (p.role !== "admin" || !p.active)
      throw Error("An active administrator account is required.");
    if (attempt === developerAttempt && reviewerTab === "developer") {
      developerUnlocked = true;
      developerPage();
    }
  } catch (err) {
    if ($("#devError")) $("#devError").textContent = err.message;
    btn.disabled = false;
  } finally {
    await verifier.auth.signOut({ scope: "local" });
  }
}
function reviewer() {
  header();
  reviewNav(!scoringSession);
  if (!scoringSession && reviewerTab === "progress") {
    let dates = state.ratings.map((x) => new Date(x.time).toDateString());
    $("#app").innerHTML =
      `<h2 class=progress-heading>All-time progress</h2><div class=progress-tiles>${[
        ["Assessments completed", dates.length, "clipboard"],
        ["Active days", new Set(dates).size, "calendar"],
        ["Current streak", streakInfo(0), "fire"],
      ]
        .map(
          ([label, n, kind]) =>
            `<div class="card progress-tile">${kind === "fire" ? fireArt(n) : statArt(kind)}<div><small>${label}</small><div class=metric>${n}</div></div></div>`,
        )
        .join("")}</div>`;
    return;
  }
  if (!scoringSession && reviewerTab === "developer") return developerPage();
  if (!scoringSession && reviewerTab === "profile") {
    $("#app").innerHTML =
      `<div class="card profile-card"><button id=avatarButton class=avatar-button onclick=cycleAvatar() aria-label="Change surgeon animation">${surgeonArt()}</button><h2>${esc(profile.full_name)}</h2><p class=muted>Physician Reviewer</p><button class=profile-signout onclick=signOut()> <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 17l5-5-5-5m5 5H3m9-8h7v16h-7"/></svg> Sign out</button></div><button class=developer-entry onclick=developerPage()><span>⚙ &nbsp; Developer tools</span><span>›</span></button>`;
    return;
  }
  let r = Number(role),
    q = current(),
    n = done(r),
    today = state.daily.completed,
    goal = state.daily.goal,
    remaining = state.daily.remaining,
    streak = streakInfo(r),
    phrases = streak
      ? ["You’re on a roll.", "Consistency looks good on you.", "Keep that fire burning."]
      : n
        ? [
            "A fresh spark starts today.",
            "Even the best fires need rekindling.",
            "Time to reignite.",
          ]
        : [
            "Every fire starts with a spark.",
            "Ready to light the first flame.",
            "One assessment is all it takes.",
          ];
  if (scoringSession && q) return scoringPage(today, goal, q);
  if (scoringSession && !q) {
    scoringSession = false;
    reviewNav(true);
    $("#app").innerHTML =
      `<div class=card><h2>You're all caught up for today!</h2><p>${today} assessments completed today.</p><button class=primary onclick=reviewer()>Return to Home</button></div>`;
    window.scrollTo(0, 0);
    return;
  }
  $("#app").innerHTML =
    `<div class=welcome><h2>Welcome, ${esc(state.reviewers[r].name)}</h2></div><button class="primary start" ${q ? "" : "disabled"} onclick="scoringSession=true;reviewer();window.scrollTo(0,0)">${today > 0 ? "Continue Scoring" : "Start Today's Scoring"} →</button><div class="card streak">${fireArt(streak)}<div><h3>${streak} day streak</h3><p class=muted>${phrases[Math.floor(Date.now() / 86400000) % phrases.length]}</p></div></div><div class=card><div class=row><b>Today's progress</b><span class=tag>${goal ? Math.min(100, Math.round((today / goal) * 100)) : 0}% of daily goal</span></div><div class=metric>${Math.min(today, goal)} / ${goal}</div>${bar(Math.min(today, goal), goal)}<p class=muted>${remaining} assessment${remaining === 1 ? "" : "s"} available${today >= goal && goal > 0 ? " · Daily goal reached!" : ""}</p></div>`;
  if (!q) {
    $("#app").innerHTML += `<div class=card>You're all caught up for today!</div>`;
    return;
  }
}

// ===== Scoring page & radiograph viewer =====
let activeRadiograph = 0;
function selectRadiograph(i) {
  activeRadiograph = i;
  document
    .querySelectorAll(".radiograph-panel")
    .forEach((el, j) => el.classList.toggle("current-view", i === j));
  document
    .querySelectorAll(".radiograph-toggle button")
    .forEach((el, j) => el.setAttribute("aria-pressed", String(i === j)));
  syncZoomSlider(i);
  updateView();
}
function scoringPage(today, goal, q) {
  activeRadiograph = 0;
  let c = state.cases.find((c) => c.id === q.caseId);
  $("#app").innerHTML =
    `<div class='row scoring-toolbar' style='margin-bottom:16px'><button class=workspace-action onclick=backHome()><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 19-7-7 7-7M5 12h14"/></svg> Back to home</button><b>${today} scored today</b></div><div class=card id=assessment><div class=row><h3>Assessment ${today + 1}</h3></div><div class="radiograph-toggle" role="group" aria-label="Radiograph view"><button type="button" aria-pressed="true" onclick="selectRadiograph(0)">AP view</button><button type="button" aria-pressed="false" onclick="selectRadiograph(1)">Lateral view</button></div><div class="grid radiograph-grid">${["ap", "lat"].map((v, i) => `<div class="radiograph-panel ${i === 0 ? "current-view" : ""}"><div class=view data-i=${i}><img draggable=false src="${c[v]}"></div><p style='text-align:center;margin:8px'>${i ? "Lateral" : "AP"} view</p></div>`).join("")}</div><div class="row viewer-controls"><label class=zoom-control>Zoom <input type=range min=1 max=4 step=.01 value=${zoom[0]} oninput='setViewerZoom(+this.value)'></label><label>Brightness <input type=range min=40 max=180 value=${bright} oninput='bright=+this.value;updateView()'></label><label>Contrast <input type=range min=40 max=200 value=${contrast} oninput='contrast=+this.value;updateView()'></label><button class=workspace-action onclick='resetView();updateView();document.querySelectorAll("input[type=range]").forEach((e,i)=>e.value=[1,100,100][i])'><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 1 2.6 6.4M3 12V5m0 7h7"/></svg> Reset view</button></div></div><div class="card rating-card"><div id=scoring></div><label class=note-label id=noteLabel for=note>Optional note</label><div id=noteHelp class=note-bubble role=status hidden>Please explain why the selected cortex or cortices cannot be scored.</div><textarea id=note oninput=validateScores() aria-describedby=noteHelp style='width:100%;padding:10px;border:1px solid #ccdadd;border-radius:8px' placeholder='Image quality or scoring concern'></textarea><div class='row rating-footer' style='margin-top:16px'><div id=total></div><button id=submit class=primary onclick=submitRating()>Submit & next →</button></div><small class=keyboard-hint><span>Score using <kbd>1–4</kbd> or <kbd>N</kbd></span><span>Press <kbd>Enter</kbd> to submit</span></small></div>`;
  drawScores();
  updateView();
  document.querySelectorAll(".view").forEach(bindRadiographViewer);
}
function bindRadiographViewer(el) {
  const i = Number(el.dataset.i),
    points = new Map();
  const local = (e) => ({ x: e.clientX, y: e.clientY });
  const geometry = () => {
    const p = [...points.values()];
    return p.length === 2
      ? {
          x: (p[0].x + p[1].x) / 2,
          y: (p[0].y + p[1].y) / 2,
          d: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y),
        }
      : p[0];
  };
  function scaleAt(value, x, y, dx = 0, dy = 0) {
    const old = zoom[i],
      z = Math.max(1, Math.min(4, value)),
      r = el.getBoundingClientRect(),
      cx = x - r.left - r.width / 2,
      cy = y - r.top - r.height / 2;
    offsets[i] = [
      cx - ((cx - offsets[i][0]) * z) / old + dx,
      cy - ((cy - offsets[i][1]) * z) / old + dy,
    ];
    zoom[i] = z;
    if (z === 1) offsets[i] = [0, 0];
    syncZoomSlider(i);
    updateView();
  }
  el.addEventListener("pointerdown", (e) => {
    if ((e.pointerType === "mouse" && e.button !== 0) || points.size >= 2) return;
    e.preventDefault();
    points.set(e.pointerId, local(e));
    el.setPointerCapture(e.pointerId);
    el.classList.add("dragging");
  });
  el.addEventListener("pointermove", (e) => {
    if (!points.has(e.pointerId)) return;
    const before = geometry();
    points.set(e.pointerId, local(e));
    const after = geometry();
    if (points.size === 2 && before.d > 0) {
      scaleAt(
        (zoom[i] * after.d) / before.d,
        before.x,
        before.y,
        after.x - before.x,
        after.y - before.y,
      );
    } else if (zoom[i] > 1) {
      offsets[i][0] += after.x - before.x;
      offsets[i][1] += after.y - before.y;
      updateView();
    }
  });
  const end = (e) => {
    points.delete(e.pointerId);
    if (!points.size) el.classList.remove("dragging");
  };
  ["pointerup", "pointercancel", "lostpointercapture"].forEach((n) => el.addEventListener(n, end));
  el.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1);
      scaleAt(zoom[i] * Math.exp(-delta * 0.008), e.clientX, e.clientY);
    },
    { passive: false },
  );
  el.addEventListener("dblclick", (e) => {
    e.preventDefault();
    scaleAt(zoom[i] > 1 ? 1 : 2, e.clientX, e.clientY);
  });
  el.addEventListener("dragstart", (e) => e.preventDefault());
  el.querySelector("img").addEventListener("load", updateView);
}
function syncZoomSlider(i) {
  const slider = $(".zoom-control input");
  if (slider) slider.value = zoom[i];
}
function setViewerZoom(value) {
  for (let i = 0; i < 2; i++) {
    const ratio = value / zoom[i];
    offsets[i] = value === 1 ? [0, 0] : offsets[i].map((v) => v * ratio);
    zoom[i] = value;
  }
  updateView();
}
function backHome() {
  if (busy) return;
  if (
    (scores.some((x) => x !== null) || $("#note")?.value) &&
    !confirm("Discard this unfinished assessment?")
  )
    return;
  scores = [null, null, null, null];
  resetView();
  scoringSession = false;
  reviewer();
  window.scrollTo(0, 0);
}
let viewerFrame = 0;
function updateView() {
  if (viewerFrame) return;
  viewerFrame = requestAnimationFrame(() => {
    viewerFrame = 0;
    document.querySelectorAll(".view img").forEach((im) => {
      const el = im.parentElement,
        i = Number(el.dataset.i),
        z = zoom[i];
      if (!el.clientWidth || !im.offsetWidth) return;
      const maxX = Math.max(0, (im.offsetWidth * z - el.clientWidth) / 2),
        maxY = Math.max(0, (im.offsetHeight * z - el.clientHeight) / 2);
      offsets[i][0] = Math.max(-maxX, Math.min(maxX, offsets[i][0]));
      offsets[i][1] = Math.max(-maxY, Math.min(maxY, offsets[i][1]));
      el.classList.toggle("is-zoomed", z > 1);
      im.style.transform = `translate3d(${offsets[i][0]}px,${offsets[i][1]}px,0) scale(${z})`;
      const filter = `brightness(${bright}%) contrast(${contrast}%)`;
      if (im.style.filter !== filter) im.style.filter = filter;
    });
  });
}
function drawScores() {
  let names = [
    "Medial cortex · AP",
    "Lateral cortex · AP",
    "Anterior cortex · lateral",
    "Posterior cortex · lateral",
  ];
  $("#scoring").innerHTML = names
    .map(
      (name, i) =>
        `<div class=cortex-row><div><span class=cortex-name>${name.split(" · ")[0]}</span><span class=cortex-view>${name.split(" · ")[1]} view</span></div><div class=score-wrap><div class=score>${[1, 2, 3, 4, "NA"].map((v) => `<button class='${scores[i] === v ? "active" : ""}' aria-pressed='${scores[i] === v}' onclick='choose(${i},${JSON.stringify(v).replace(/"/g, "&quot;")})'><strong>${v === "NA" ? "N/A" : v}</strong><span>${{ 1: "No callus", 2: "Nonbridging callus", 3: "Bridging callus", 4: "Remodeled cortex", NA: "Unscorable" }[v]}</span></button>`).join("")}</div><p class=mobile-definition>${{ 1: "1 · No callus", 2: "2 · Nonbridging callus", 3: "3 · Bridging callus", 4: "4 · Remodeled cortex", NA: "N/A · Unscorable" }[scores[i]] || "Select a score to see its definition."}</p></div></div>`,
    )
    .join("");
  validateScores();
}
function validateScores() {
  let complete = scores.every((x) => x !== null),
    na = scores.includes("NA"),
    note = $("#note");
  $("#noteHelp").hidden = !na;
  $("#noteLabel").textContent = na ? "Required note" : "Optional note";
  note.required = na;
  $("#total").innerHTML =
    '<small>Total mRUST</small><div class="metric ' +
    (na ? "na-total" : "") +
    '">' +
    (na ? "N/A" : complete ? scores.reduce((a, b) => a + b, 0) + " / 16" : "— / 16") +
    "</div>";
  $("#submit").disabled = busy || !complete || (na && !note.value.trim());
}
function choose(i, v) {
  if (busy) return;
  scores[i] = scores[i] === v ? null : v;
  drawScores();
}
document.addEventListener("keydown", (e) => {
  if (
    role === "admin" ||
    role === "missing" ||
    role === "login" ||
    /INPUT|TEXTAREA|SELECT|BUTTON/.test(e.target.tagName) ||
    !scoringSession ||
    !current()
  )
    return;
  let i = scores.indexOf(null);
  if (i >= 0 && /^[1-4nN]$/.test(e.key)) {
    choose(i, e.key.toLowerCase() === "n" ? "NA" : +e.key);
    e.preventDefault();
  } else if (e.key === "Enter" && i < 0) submitRating();
});

// ===== CSV export =====
async function exportCSV() {
  if (busy) return;
  runTask(async () => {
    await refresh();
    if (role !== "admin") return;
    let names = new Map(state.cases.map((c) => [c.id, c.name]));
    let rows = [
      [
        "case_id",
        "reviewer",
        "assignment_id",
        "duplicate",
        "medial",
        "lateral",
        "anterior",
        "posterior",
        "total",
        "timestamp",
        "note",
      ],
      ...state.ratings
        .filter((r) => names.has(r.caseId))
        .sort(
          (a, b) =>
            compareCase(names.get(a.caseId), names.get(b.caseId)) ||
            String(a.time).localeCompare(String(b.time)),
        )
        .map((r) => [
          names.get(r.caseId),
          state.reviewers[r.reviewer]?.name,
          r.assignment,
          r.duplicate,
          ...r.scores,
          r.scores.includes("NA") ? "" : r.scores.reduce((a, b) => a + b, 0),
          r.time,
          r.note,
        ]),
    ];
    let csv = rows
      .map((row) =>
        row
          .map(
            (v) =>
              '"' +
              String(v ?? "")
                .replace(/^[=+@-]/, "'$&")
                .replace(/"/g, '""') +
              '"',
          )
          .join(","),
      )
      .join("\r\n");
    let a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = "fracturescore-ratings.csv";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
}

// ===== Supabase client, auth & data loading =====
const client = window.supabase.createClient(
  "https://dwyovrzynqzkheimeygm.supabase.co",
  "sb_publishable_o7wug711RW5oiah4WVef0w_qQgmgKBQ",
);
let profile,
  nextCase,
  busy = false,
  imageUrls = [];
function check(r) {
  if (r.error) throw Error(r.error.message);
  return r.data;
}
async function all(table) {
  let out = [];
  for (let i = 0; ; i += 500) {
    let rows = check(
      await client
        .from(table)
        .select("*")
        .order("id")
        .range(i, i + 499),
    );
    out.push(...rows);
    if (rows.length < 500) return out;
  }
}
async function rpc(name, args = {}) {
  return check(await client.rpc(name, args));
}
async function edge(body) {
  let r = await client.functions.invoke("manage-reviewers", { body });
  return check(r);
}
async function reviewerIdentifier(name) {
  let normalized = name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  let digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalized));
  return (
    "reviewer-" +
    Array.from(new Uint8Array(digest))
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 40) +
    "@example.com"
  );
}
async function loginIdentifier(value) {
  return value.includes("@") ? value.trim() : reviewerIdentifier(value);
}
async function signOut() {
  developerUnlocked = false;
  avatarScene = 0;
  try {
    check(await client.auth.signOut());
    release();
    state = { cases: [], reviewers: [], queues: [], ratings: [] };
    nextCase = null;
    scoringSession = false;
    scores = [null, null, null, null];
    login();
  } catch (e) {
    alert(e.message);
  }
}
const standalone = () =>
  matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
function login(mode = "") {
  developerUnlocked = false;
  reviewNav(false);
  reviewerTab = "home";
  previewOffset = 0;
  role = "login";
  $("#headerLabel").textContent = "";
  document.body.classList.remove("surgeon");
  document.body.classList.add("auth-screen");
  window.scrollTo(0, 0);
  let welcome = onboarding && !standalone() && !mode;
  if (welcome) return installWelcome();
  let admin = mode === "admin";
  $("#app").innerHTML =
    `<section class=auth-shell><div class=auth-brand>◈</div>${!mode || mode === "choose" ? `<h2>Welcome to FractureScore</h2><p class=muted>Choose your workspace to continue.</p><button class=role-choice onclick="login('physician')"><b>Physician</b><small>Complete radiograph assessments</small><span>→</span></button><button class=role-choice onclick="login('admin')"><b>Administrator</b><small>Manage research and reviewers</small><span>→</span></button>` : `<h2>${admin ? "Administrator" : "Physician"} sign in</h2><p class=muted>${admin ? "Access your research dashboard." : "Welcome back. Enter your credentials to continue."}</p><form id=loginForm><label>${admin ? "Email address" : "Name"}<input id=email type=${admin ? "email" : "text"} autocomplete=username required placeholder="${admin ? "you@example.com" : "Dr. Smith"}"></label><label>${admin ? "Password" : "Access key"}<input id=key type=password autocomplete=current-password required></label><button class="primary auth-button">Sign in →</button></form><button class=auth-back onclick="login('choose')">← Choose another workspace</button>`}<p id=loginError role=alert></p></section>`;
  if (!$("#loginForm")) return;
  $("#loginForm").onsubmit = async (e) => {
    e.preventDefault();
    let btn = e.target.querySelector("button");
    btn.disabled = true;
    try {
      let value = $("#email").value.trim(),
        password = $("#key").value;
      document.activeElement.blur();
      check(
        await client.auth.signInWithPassword({
          email: admin ? value : await reviewerIdentifier(value),
          password: admin ? password : password.trim(),
        }),
      );
      await refresh();
    } catch (err) {
      if ($("#loginError")) $("#loginError").textContent = err.message;
      btn.disabled = false;
    }
  };
}
function header() {
  let el = $("#headerLabel");
  el.innerHTML = "";
  if (role !== "admin") return;
  let b = document.createElement("button");
  b.className = "signout";
  b.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 17l5-5-5-5m5 5H3m9-8h7a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-7"/></svg> Sign out';
  b.onclick = signOut;
  el.append(b);
}
function release() {
  imageUrls.forEach(URL.revokeObjectURL);
  imageUrls = [];
}
async function refresh() {
  let user = check(await client.auth.getUser());
  if (!user?.user) return login();
  profile = check(await client.from("profiles").select("*").eq("id", user.user.id).single());
  if (!profile.active) throw Error("Account inactive");
  release();
  if (profile.role === "admin") {
    role = "admin";
    let [p, c, a, r, t] = await Promise.all(
      ["profiles", "cases", "assignments", "assessments", "study_settings"].map((x) =>
        x === "study_settings"
          ? client.from(x).select("*").eq("id", 1).single().then(check)
          : all(x),
      ),
    );
    let reviewers = p
      .filter((x) => x.role === "reviewer")
      .map((x) => ({ id: x.id, name: x.full_name, active: x.active }));
    let idx = new Map(reviewers.map((x, i) => [x.id, i]));
    let amap = new Map(a.map((x) => [x.id, x]));
    state = {
      reviewers,
      cases: c.map((x) => ({
        id: x.id,
        name: x.case_code,
        ap_path: x.ap_path,
        lateral_path: x.lateral_path,
      })),
      queues: reviewers.map((x) =>
        a
          .filter((y) => y.reviewer_id === x.id && (!y.cancelled || y.completed_at))
          .map((y) => ({ id: y.id, caseId: y.case_id })),
      ),
      ratings: r
        .filter((x) => amap.has(x.assignment_id))
        .map((x) => {
          let y = amap.get(x.assignment_id);
          return {
            reviewer: idx.get(y.reviewer_id),
            assignment: y.id,
            caseId: y.case_id,
            duplicate: y.review_number > 1,
            round: y.review_number,
            scores: x.unscorable
              ? ["NA", "NA", "NA", "NA"]
              : [x.medial_score, x.lateral_score, x.anterior_score, x.posterior_score],
            note: x.notes,
            time: x.submitted_at,
          };
        }),
      settings: { reviews: t.reviews_per_case, days: t.minimum_repeat_days, goal: t.daily_goal },
    };
  } else {
    role = "0";
    let [q, stats] = await Promise.all([rpc("next_review"), rpc("reviewer_progress")]);
    nextCase = q[0] || null;
    let st = stats;
    state = {
      reviewers: [{ id: profile.id, name: profile.full_name }],
      cases: [],
      queues: [[]],
      daily: {
        completed: Number(st.completed_today),
        goal: Number(st.daily_goal),
        remaining: Number(st.available_today),
      },
      ratings: st.dates.map((time, i) => ({ reviewer: 0, time, assignment: String(i) })),
      settings: { goal: st.daily_goal },
    };
    if (nextCase) {
      let imgs = await Promise.all(
        [nextCase.ap_path, nextCase.lateral_path].map(async (path) => {
          let blob = check(await client.storage.from("radiographs").download(path));
          let url = URL.createObjectURL(blob);
          imageUrls.push(url);
          return url;
        }),
      );
      state.cases = [{ id: nextCase.assignment_id, ap: imgs[0], lat: imgs[1] }];
    }
  }
  render();
  header();
}
function current() {
  return nextCase ? { id: nextCase.assignment_id, caseId: nextCase.assignment_id } : null;
}
async function runTask(fn) {
  if (busy) return;
  busy = true;
  try {
    await fn();
  } catch (e) {
    alert(e.message || String(e));
  } finally {
    busy = false;
  }
}
function reviewerLink() {
  let u = new URL(location.href);
  u.search = "?welcome=1";
  u.hash = "";
  return u.href;
}
async function copyLink() {
  try {
    await navigator.clipboard.writeText(reviewerLink());
    alert("Sign-in link copied.");
  } catch {
    prompt("Copy sign-in link", reviewerLink());
  }
}

// ===== Reviewer management (admin actions) =====
function addReviewer() {
  let name = $("#reviewerName").value.trim();
  if (!name) return;
  if (name.includes("@")) return alert("Enter a name, not an email address.");
  runTask(async () => {
    let email = await reviewerIdentifier(name);
    let r = await edge({ action: "create", full_name: name, email });
    prompt("Copy this access key now and deliver it privately to the reviewer.", r.access_key);
    await rpc("sync_reviewer_queues");
    await refresh();
  });
}

function deleteReviewer(i) {
  if (!confirm("Deactivate this reviewer? Existing ratings will be retained.")) return;
  runTask(async () => {
    await edge({ action: "deactivate", reviewer_id: state.reviewers[i].id });
    await rpc("sync_reviewer_queues");
    await refresh();
  });
}
function resetKey(i) {
  if (!confirm("Replace this reviewer’s access key?")) return;
  runTask(async () => {
    let r = await edge({ action: "reset_key", reviewer_id: state.reviewers[i].id });
    prompt("Copy the new key and deliver it privately.", r.access_key);
  });
}

// ===== Radiograph uploads & study settings =====
async function storePair(name, ap, lat) {
  let id = uid(),
    paths = [id + "/ap", id + "/lat"];
  for (let [i, data] of [ap, lat].entries()) {
    let blob = await (await fetch(data)).blob();
    check(
      await client.storage
        .from("radiographs")
        .upload(paths[i], blob, { contentType: blob.type, upsert: false }),
    );
  }
  check(
    await client
      .from("cases")
      .insert({ id, case_code: name, ap_path: paths[0], lateral_path: paths[1] }),
  );
}
function uploadPair() {
  let name = $("#caseName").value.trim();
  if (!name || !pending.ap || !pending.lat) return alert("Enter a case ID and select both images.");
  if (state.cases.some((c) => c.name === name)) return alert("Case ID already exists.");
  runTask(async () => {
    await storePair(name, pending.ap, pending.lat);
    pending = {};
    await rpc("sync_reviewer_queues");
    await refresh();
    $("#uploadstatus").textContent = "Pair imported and assigned.";
  });
}
async function png(data) {
  let im = new Image();
  im.src = data;
  await im.decode();
  let c = document.createElement("canvas");
  c.width = im.width;
  c.height = im.height;
  c.getContext("2d").drawImage(im, 0, 0);
  return c.toDataURL("image/png");
}
function demo() {
  runTask(async () => {
    for (let i = 1; i <= 6; i++) {
      let name = "DEMO-" + i;
      if (!state.cases.some((c) => c.name === name))
        await storePair(name, await png(demoImage(i, "AP")), await png(demoImage(i, "LAT")));
    }
    await rpc("sync_reviewer_queues");
    await refresh();
  });
}
function applySettings() {
  let reviews = +$("#reviewCount").value,
    days = +$("#repeatDays").value;
  if (
    !Number.isInteger(reviews) ||
    reviews < 1 ||
    reviews > 20 ||
    !Number.isInteger(days) ||
    days < 7 ||
    days > 365
  )
    return alert("Choose valid settings.");
  if (!confirm("Update pending assignments?")) return;
  runTask(async () => {
    check(
      await client
        .from("study_settings")
        .update({ reviews_per_case: reviews, minimum_repeat_days: days })
        .eq("id", 1),
    );
    await rpc("sync_reviewer_queues");
    await refresh();
  });
}
async function submitRating() {
  let q = current();
  if (
    busy ||
    !q ||
    scores.includes(null) ||
    (scores.includes("NA") && !$("#note").value.trim()) ||
    !$("#submit") ||
    $("#submit").disabled
  )
    return;
  $("#submit").disabled = true;
  busy = true;
  try {
    let na = scores.includes("NA");
    await rpc("submit_review", {
      p_assignment_id: q.id,
      p_medial: na ? null : scores[0],
      p_lateral: na ? null : scores[1],
      p_anterior: na ? null : scores[2],
      p_posterior: na ? null : scores[3],
      p_unscorable: na,
      p_notes: $("#note").value,
    });
    scores = [null, null, null, null];
    resetView();
    nextCase = null;
    $("#app").textContent = "Assessment saved. Loading next case…";
    await refresh();
    window.scrollTo(0, 0);
  } catch (e) {
    alert(e.message);
    if ($("#submit")) drawScores();
    else
      $("#app").innerHTML =
        '<button onclick="refresh().catch(e=>alert(e.message))">Reload dashboard</button>';
  } finally {
    busy = false;
    if ($("#submit")) validateScores();
  }
}


// ===== Onboarding / install flow =====
const installKey = "fracturescore-onboarding-v1";
let onboarding = new URLSearchParams(location.search).has("welcome");
try {
  if (localStorage.getItem(installKey)) onboarding = false;
} catch {}
if (standalone()) onboarding = false;
// Remove the query before any installation, so even a shortcut opens the app itself.
if (new URLSearchParams(location.search).has("welcome"))
  history.replaceState(null, "", location.pathname);
let installPrompt = null,
  installStep = 0;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installPrompt = e;
});
window.addEventListener("appinstalled", () => {
  try {
    localStorage.setItem(installKey, "1");
  } catch {}
  if ($("#installStatus"))
    $("#installStatus").textContent = "Open FractureScore from your home screen.";
});
function finishInstall() {
  onboarding = false;
  try {
    localStorage.setItem(installKey, "1");
  } catch {}
  login("choose");
}
const shareIcon =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 15V2m-5 5 5-5 5 5M7 10H4v12h16V10h-3"/></svg>';
const iosSteps = [
  [
    "Open the Share menu",
    "In Safari, tap the Share icon. On some versions, open the More (…) menu first.",
  ],
  ["Add to Home Screen", "Scroll down in the Share menu and tap Add to Home Screen."],
  [
    "Confirm installation",
    "Keep the name FractureScore. If shown, enable Open as Web App, then tap Add.",
  ],
  ["Open FractureScore", "Return to your Home Screen and tap the FractureScore icon."],
];
function installWelcome(device = "") {
  role = "login";
  reviewNav(false);
  document.body.classList.add("auth-screen");
  let art = [
    `<div class="mock-address">auveenhajar.github.io</div><div class="mock-page"><div class="mini-brand">◈</div><b>FractureScore</b></div><div class="mock-toolbar"><span>‹</span><span>›</span><span class="tap-target">${shareIcon}</span><span>▢</span></div>`,
    `<div class="mock-page"><div class="mini-brand">◈</div><b>FractureScore</b></div><div class="mock-sheet"><div class="handle"></div><div class="mock-line">Copy</div><div class="mock-line">Add Bookmark</div><div class="mock-line tap-target">Add to Home Screen <b>⊞</b></div></div>`,
    `<div class="mock-top"><span>Cancel</span><b class="tap-target">Add</b></div><h3>Add to Home Screen</h3><div class="mock-line"><div class="mini-brand">◈</div> FractureScore</div><div class="mock-line">Open as Web App <span>●</span></div>`,
    `<div class="mock-home"><div class="home-icon tap-target"><img src="icon.png" alt=""><small>FractureScore</small></div></div>`,
  ];
  $("#app").innerHTML =
    `<section class="auth-shell install-shell"><div class=auth-brand>◈</div>${!device ? `<h2>FractureScore</h2><p class=muted>Independent fracture healing assessments, wherever you are.</p><h3 class="install-heading">Install on your phone</h3><button class=role-choice onclick="installStep=0;installWelcome('iphone')"><b>iPhone</b><small>Install using Safari</small><span>→</span></button><button class=role-choice onclick="installWelcome('android')"><b>Android</b><small>Install using Chrome</small><span>→</span></button>` : device === "iphone" ? `<button class="install-back" onclick="installWelcome()">← Choose device</button><h2>Install on iPhone</h2><p class=muted>Follow these four steps in Safari.</p>${iosSteps.map((step, i) => `<section class=install-card><small>STEP ${i + 1} OF 4</small><h3>${step[0]}</h3><p class=muted>${step[1]}</p><div class=phone-demo aria-hidden=true>${art[i]}</div></section>`).join("")}` : `<button class="install-back" onclick="installWelcome()">← Choose device</button><h2>Install on Android</h2><button class="primary auth-button" onclick=installAndroid()>Install FractureScore ↓</button><div id=androidFallback hidden class=install-steps>Open Chrome’s ⋮ menu, choose <b>Install app</b> or <b>Add to Home screen</b>, then confirm.</div><p id=installStatus role=status></p>`}</section>`;
  window.scrollTo(0, 0);
}
async function installAndroid() {
  if (!installPrompt) {
    $("#androidFallback").hidden = false;
    return;
  }
  let p = installPrompt;
  installPrompt = null;
  try {
    await p.prompt();
    let choice = await p.userChoice;
    if (choice.outcome === "accepted") {
      try {
        localStorage.setItem(installKey, "1");
      } catch {}
      if ($("#installStatus"))
        $("#installStatus").textContent = "Open FractureScore from your home screen.";
    } else if ($("#installStatus"))
      $("#installStatus").textContent =
        "Installation cancelled. You can try again using the Chrome menu.";
  } catch {
    if ($("#androidFallback")) $("#androidFallback").hidden = false;
  }
}

// ===== Case inventory selection & deletion =====
const selectedCases = new Set();
let caseAscending = true;
const compareCase = (a, b) =>
  String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
const sortedCases = () =>
  [...state.cases].sort((a, b) => (caseAscending ? 1 : -1) * compareCase(a.name, b.name));
const downloadIcon =
    '<svg viewBox="0 0 24 24"><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/></svg>',
  refreshIcon = '<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2 6M20 4v7h-7"/></svg>';
function updateSelection() {
  let ids = new Set(state.cases.map((c) => c.id));
  for (let id of selectedCases) if (!ids.has(id)) selectedCases.delete(id);
  let b = $("#bulkDelete"),
    a = $("#selectAll");
  if (!b || !a) return;
  b.disabled = !selectedCases.size;
  b.textContent = `Delete selected (${selectedCases.size})`;
  a.checked = ids.size > 0 && selectedCases.size === ids.size;
  a.indeterminate = selectedCases.size > 0 && !a.checked;
}
function selectCase(i, on) {
  let c = state.cases[i];
  if (c) {
    on ? selectedCases.add(c.id) : selectedCases.delete(c.id);
  }
  updateSelection();
}
function selectAllCases(on) {
  selectedCases.clear();
  if (on) state.cases.forEach((c) => selectedCases.add(c.id));
  document.querySelectorAll(".case-check").forEach((el) => (el.checked = on));
  updateSelection();
}
function deleteCase(i) {
  if (state.cases[i]) deleteCases([state.cases[i]]);
}
function deleteSelected() {
  deleteCases(state.cases.filter((c) => selectedCases.has(c.id)));
}
function deleteCases(cases) {
  if (busy || role !== "admin" || profile?.role !== "admin" || !cases.length) return;
  let ids = cases.map((c) => c.id),
    n = state.ratings.filter((r) => ids.includes(r.caseId)).length;
  if (
    !confirm(
      `Permanently delete ${cases.length} pair(s), all assignments and ${n} completed ratings? This cannot be undone.`,
    )
  )
    return;
  if (prompt("Type DELETE to confirm permanent deletion.") !== "DELETE") return;
  runTask(async () => {
    await rpc("delete_radiograph_cases", { p_case_ids: ids });
    ids.forEach((id) => selectedCases.delete(id));
    let paths = cases.flatMap((c) => [c.ap_path, c.lateral_path]).filter(Boolean);
    let failures = [];
    for (let i = 0; i < paths.length; i += 100) {
      let batch = paths.slice(i, i + 100);
      try {
        check(await client.storage.from("radiographs").remove(batch));
      } catch (e) {
        failures.push(...batch);
      }
    }
    await refresh();
    if (failures.length)
      alert("Database records deleted. Storage cleanup failed for: " + failures.join(", "));
  });
}


// ===== Boot =====
client.auth
  .getSession()
  .then((r) => (r.data.session ? refresh() : login()))
  .catch((e) => {
    login();
    $("#loginError").textContent = e.message;
  });
