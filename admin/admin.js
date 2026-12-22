/*
 * FractureScore Research Admin — revised-study console.
 *
 * Six sections (Overview, Radiographs, Surgeons, Assignments, Exports,
 * Settings) over the additive research_v2 administrative API. All rendering
 * uses textContent/DOM APIs (no HTML string injection); the production session
 * is owned by admin-runtime.js; no tokens are written to logs or storage here.
 */
(function (root) {
  "use strict";

  var CLIENT_CONTRACT = "fs15-api-v2";
  var MAX_IMAGE_BYTES = 15 * 1024 * 1024;
  var TIMEPOINTS = [
    "Immediate postoperative",
    "2 weeks",
    "6 weeks",
    "3 months",
    "6 months",
    "12 months",
  ];

  function byId(id) {
    return document.getElementById(id);
  }

  function el(tag, props, children) {
    var node = document.createElement(tag);
    if (props) {
      for (var key in props) {
        if (Object.prototype.hasOwnProperty.call(props, key)) {
          if (key === "text") node.textContent = props[key];
          else if (key === "class") node.className = props[key];
          else if (key === "onclick") node.addEventListener("click", props[key]);
          else if (key === "hidden") node.hidden = props[key];
          else node.setAttribute(key, props[key]);
        }
      }
    }
    if (children) {
      for (var i = 0; i < children.length; i += 1) {
        if (children[i]) node.appendChild(children[i]);
      }
    }
    return node;
  }

  function clear(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function setStatus(node, message, kind) {
    if (!node) return;
    node.textContent = message || "";
    node.className = "status" + (kind ? " " + kind : "");
    if (message) {
      var live = byId("liveRegion");
      if (live) live.textContent = message;
    }
  }

  function num(value) {
    var n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function table(columns, rows) {
    var t = el("table");
    var thead = el("thead");
    var trh = el("tr");
    for (var c = 0; c < columns.length; c += 1) trh.appendChild(el("th", { text: columns[c] }));
    thead.appendChild(trh);
    t.appendChild(thead);
    var tbody = el("tbody");
    for (var r = 0; r < rows.length; r += 1) {
      var tr = el("tr");
      for (var cell = 0; cell < rows[r].length; cell += 1) {
        var td = el("td");
        var value = rows[r][cell];
        if (value instanceof Node) td.appendChild(value);
        else td.textContent = value === null || value === undefined ? "—" : String(value);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    t.appendChild(tbody);
    return t;
  }

  function progressBar(pct) {
    var wrap = el("span", { class: "progress" });
    var inner = el("span");
    inner.style.width = Math.max(0, Math.min(100, num(pct))) + "%";
    wrap.appendChild(inner);
    return wrap;
  }

  function csvCell(value) {
    var s = value === null || value === undefined ? "" : String(value);
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function toCsv(columns, rows) {
    var out = [columns.map(csvCell).join(",")];
    for (var i = 0; i < rows.length; i += 1) {
      out.push(columns.map(function (c) { return csvCell(rows[i][c]); }).join(","));
    }
    return out.join("\r\n");
  }

  function download(filename, text, mime) {
    var blob = new Blob([text], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = el("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function stamp() {
    return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  }

  var state = {
    mode: null,
    runtime: null,
    runtimeLib: null,
    reviewerAppUrl: null,
    sessionEpoch: 0,
    currentTab: "overview",
    loaded: {},
    library: null,
    surgeons: null,
    settings: null,
    assignmentPreview: null,
    upload: { ap: null, lateral: null, apUrl: null, lateralUrl: null },
    uploadCount: 0,
    duplicatePending: null,
  };

  function adminFetch(path, options) {
    var opts = options || {};
    if (!state.runtime || !state.runtime.ok) {
      return Promise.resolve({ ok: false, status: 0, payload: null, network: true });
    }
    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    return state.runtime
      .apiRequest(path, {
        method: opts.method || "GET",
        body: opts.body,
        abortController: controller || undefined,
        timeoutMs: opts.timeoutMs || 30000,
        allowRefresh: true,
      })
      .then(function (res) {
        var mapped = {
          ok: !!res.ok,
          status: res.status || 0,
          payload: res.payload === undefined ? null : res.payload,
          network: !!res.network,
          timeout: !!res.timeout,
        };
        if (mapped.status === 401 && opts.handle401 !== false) {
          showSession("Your session expired. Sign in again.", "error");
        }
        return mapped;
      });
  }

  function failureMessage(res) {
    if (res.network) return "Network problem — the server could not be reached.";
    if (res.timeout) return "The request timed out. Try again.";
    if (res.status === 400) return "The request was rejected. Check the values and try again.";
    if (res.status === 409) return (res.payload && res.payload.error) ? "Not possible: " + res.payload.error + "." : "Conflict — the study changed. Refresh and try again.";
    if (res.status === 500) return "The server could not complete the request.";
    return "Request failed (HTTP " + res.status + ").";
  }

  // ----------------------------------------------------------------- Auth
  function showSession(message, kind) {
    byId("consoleView").hidden = true;
    byId("sessionView").hidden = false;
    byId("productionSession").hidden = false;
    byId("prodLoginStatus").textContent = message || "";
    byId("prodLoginStatus").className = "status" + (kind ? " " + kind : "");
    state.sessionEpoch += 1;
  }

  function enterConsole() {
    byId("sessionView").hidden = true;
    byId("productionSession").hidden = true;
    byId("unavailableView").hidden = true;
    byId("consoleView").hidden = false;
    byId("prodLoginStatus").textContent = "";
    state.loaded = {};
    activateTab(state.currentTab, true);
    loadOverview();
  }

  function applyEnvironment() {
    // Reviewer link is configured on the runtime; the environment pill comes
    // from the overview payload on load.
  }

  function resolveRuntime() {
    var lib = root.FSAdminRuntime;
    var raw = root.FS_ADMIN_RUNTIME_CONFIG;
    if (!lib || typeof lib.parseAdminRuntimeConfig !== "function") return false;
    var origin = typeof location !== "undefined" && location ? location.origin : undefined;
    var parsed = null;
    try {
      parsed = lib.parseAdminRuntimeConfig(raw, origin);
    } catch (err) {
      parsed = null;
    }
    if (!parsed || parsed.ok !== true || parsed.mode !== "supabase") {
      state.mode = "unavailable";
      byId("unavailableView").hidden = false;
      byId("sessionView").hidden = true;
      return false;
    }
    var runtime = null;
    try {
      runtime = lib.createAdminRuntime(raw, {
        locationOrigin: origin,
        fetch: function (url, init) { return fetch(url, init); },
      });
    } catch (err) {
      runtime = null;
    }
    if (!runtime || runtime.ok !== true) {
      state.mode = "unavailable";
      byId("unavailableView").hidden = false;
      byId("sessionView").hidden = true;
      return false;
    }
    state.mode = "supabase";
    state.runtimeLib = lib;
    state.runtime = runtime;
    state.reviewerAppUrl =
      (typeof runtime.getConfig === "function" && runtime.getConfig() && runtime.getConfig().reviewerAppUrl) ||
      parsed.reviewerAppUrl ||
      null;
    byId("syntheticBanner").hidden = true;
    if (typeof runtime.onSessionChange === "function") {
      runtime.onSessionChange(function (payload) {
        if (payload && payload.type === "signed_out") showSession("Signed out.", "info");
      });
    }
    return true;
  }

  function signIn(event) {
    if (event) event.preventDefault();
    if (state.mode !== "supabase" || !state.runtime) return;
    var email = byId("adminEmail").value.trim();
    var password = byId("adminPassword").value;
    if (!email || !password) {
      setStatus(byId("prodLoginStatus"), "Enter your admin email and password.", "error");
      return;
    }
    byId("prodLoginBtn").disabled = true;
    setStatus(byId("prodLoginStatus"), "Signing in…", "info");
    state.runtime.signIn(email, password).then(
      function (result) {
        byId("adminPassword").value = "";
        byId("prodLoginBtn").disabled = false;
        if (!result || result.ok !== true) {
          setStatus(byId("prodLoginStatus"), "Sign-in failed. Check your email and password.", "error");
          return;
        }
        enterConsole();
      },
      function () {
        byId("adminPassword").value = "";
        byId("prodLoginBtn").disabled = false;
        setStatus(byId("prodLoginStatus"), "Sign-in failed. Check your email and password.", "error");
      },
    );
  }

  function signOut() {
    if (state.runtime && typeof state.runtime.signOut === "function") {
      state.runtime.signOut().catch(function () {});
    }
    showSession("Signed out.", "info");
  }

  // ----------------------------------------------------------------- Tabs
  var TAB_LOADERS = {
    overview: loadOverview,
    radiographs: loadRadiographs,
    surgeons: loadSurgeons,
    assignments: loadAssignments,
    exports: function () { setStatus(byId("expStatus"), "", ""); },
    settings: loadSettings,
  };

  function activateTab(name, force) {
    state.currentTab = name;
    var tabs = ["overview", "radiographs", "surgeons", "assignments", "exports", "settings"];
    for (var i = 0; i < tabs.length; i += 1) {
      var isActive = tabs[i] === name;
      byId("tab-" + tabs[i]).hidden = !isActive;
      byId("tabbtn-" + tabs[i]).setAttribute("aria-selected", isActive ? "true" : "false");
    }
    if (state.loaded[name] && !force) return;
    state.loaded[name] = true;
    var loader = TAB_LOADERS[name];
    if (loader) loader();
  }

  // ----------------------------------------------------------------- Overview
  function envLabel(environment) {
    if (environment === "accelerated_synthetic") return "Accelerated synthetic study — not formal research data";
    if (environment === "pilot") return "Pilot study — synthetic/authorized demonstration data";
    return "Formal study";
  }

  function loadOverview() {
    var stats = byId("overviewStats");
    var env = byId("overviewEnv");
    clear(env);
    env.appendChild(el("span", { class: "pill pill-study", text: "Loading…" }));
    adminFetch("/api/admin/revised/overview").then(function (res) {
      if (!res.ok || !res.payload) {
        setStatus(byId("appSubtitle"), failureMessage(res), "error");
        return;
      }
      var data = res.payload;
      var study = data.study || {};
      var environment = study.environment || "pilot";
      clear(env);
      env.className = "env-banner card env-" + environment;
      env.appendChild(el("span", { class: "pill pill-study", text: study.study_code || "study" }));
      env.appendChild(el("strong", { text: envLabel(environment) }));
      var pill = byId("studyStatusPill");
      pill.textContent = (study.study_code || "study") + " · " + (environment === "formal" ? "Formal" : environment === "pilot" ? "Pilot" : "Accelerated");
      byId("appSubtitle").textContent = "Managing " + (study.title || "the revised study");

      var s = data.stats || {};
      clear(stats);
      var cards = [
        ["Patients in library", s.total_patients, false],
        ["Validated radiograph pairs", s.validated_pairs, false],
        ["Participating surgeons", s.surgeons, false],
        ["Completed assessments", s.completed_assessments, true],
        ["Completed matched comparisons", s.matched_comparisons, true],
        ["Completed reliability comparisons", s.reliability_comparisons, true],
      ];
      for (var i = 0; i < cards.length; i += 1) {
        var card = el("div", { class: "stat" + (cards[i][2] ? " accent" : "") });
        card.appendChild(el("div", { class: "stat-value", text: num(cards[i][1]) }));
        card.appendChild(el("div", { class: "stat-label", text: cards[i][0] }));
        stats.appendChild(card);
      }
      var lib = el("div", { class: "stat-bar" });
      lib.appendChild(el("span", {}, [el("b", { text: String(num(s.total_pairs)) }), document.createTextNode(" radiograph pairs in library")]));
      lib.appendChild(el("span", {}, [el("b", { text: String(num(s.assigned_pairs)) }), document.createTextNode(" assigned")]));
      lib.appendChild(el("span", {}, [el("b", { text: String(num(s.unassigned_pairs)) }), document.createTextNode(" not yet assigned")]));
      lib.appendChild(el("span", {}, [el("b", { text: String(num(s.completed_today)) }), document.createTextNode(" completed today")]));
      stats.appendChild(lib);

      renderSurgeonProgress(data.surgeons || [], byId("overviewSurgeons"));
    });
  }

  function statusBadge(status) {
    var label = status === "withdrawn" ? "Withdrawn" : status === "suspended" ? "Suspended" : "Active";
    return el("span", { class: "badge " + status, text: label });
  }

  function renderSurgeonProgress(rows, target) {
    clear(target);
    if (!rows.length) {
      target.appendChild(el("p", { class: "muted", text: "No surgeons enrolled yet." }));
      return;
    }
    var body = rows.map(function (r) {
      return [
        r.full_name || r.code,
        r.completed_tasks,
        r.assigned_tasks,
        progressBar(r.pct),
        r.completed_today,
        r.last_active ? String(r.last_active).slice(0, 10) : "—",
      ];
    });
    target.appendChild(table(["Surgeon", "Completed", "Assigned", "Progress", "Today", "Last active"], body));
  }

  // ----------------------------------------------------------------- Radiographs
  function loadRadiographs() {
    loadLibraryData(function () {
      populatePatientDatalist();
    });
  }

  function loadLibraryData(done) {
    adminFetch("/api/admin/revised/patients").then(function (res) {
      if (!res.ok || !res.payload) {
        setStatus(byId("upStatus"), failureMessage(res), "error");
        return;
      }
      state.library = res.payload;
      renderLibrarySummary();
      renderLibrary();
      if (done) done();
    });
  }

  function renderLibrarySummary() {
    var lib = state.library || { summary: {} };
    var s = lib.summary || {};
    var bar = byId("libSummary");
    clear(bar);
    var parts = [
      ["Total patients", s.patients],
      ["Radiograph pairs", s.pairs],
      ["Validated pairs", s.validated_pairs],
      ["Assigned pairs", s.assigned_pairs],
      ["Unassigned pairs", s.unassigned_pairs],
    ];
    for (var i = 0; i < parts.length; i += 1) {
      bar.appendChild(el("span", {}, [el("b", { text: String(num(parts[i][1])) }), document.createTextNode(" " + parts[i][0])]));
    }
  }

  function populatePatientDatalist() {
    var list = byId("upPatientList");
    clear(list);
    var lib = state.library || { patients: [] };
    var seen = {};
    for (var i = 0; i < (lib.patients || []).length; i += 1) {
      var code = lib.patients[i].patient_code;
      if (seen[code]) continue;
      seen[code] = true;
      list.appendChild(el("option", { value: code }));
    }
    // timepoint filter options
    var filter = byId("libTimepointFilter");
    var current = filter.value;
    clear(filter);
    filter.appendChild(el("option", { value: "", text: "All timepoints" }));
    for (var t = 0; t < TIMEPOINTS.length; t += 1) {
      filter.appendChild(el("option", { value: TIMEPOINTS[t], text: TIMEPOINTS[t] }));
    }
    filter.value = current;
  }

  function filteredPairs() {
    var lib = state.library || { pairs: [] };
    var search = byId("libSearch").value.trim().toLowerCase();
    var tp = byId("libTimepointFilter").value;
    var status = byId("libStatusFilter").value;
    var rows = (lib.pairs || []).filter(function (p) {
      if (tp && p.visit_label !== tp) return false;
      if (status === "unassigned" && p.assigned_surgeons > 0) return false;
      if (status === "assigned" && p.assigned_surgeons === 0) return false;
      if (search) {
        var hay = (p.patient_code + " " + p.encounter_code + " " + (p.visit_label || "")).toLowerCase();
        if (hay.indexOf(search) === -1) return false;
      }
      return true;
    });
    var sort = byId("libSort").value;
    rows.sort(function (a, b) {
      if (sort === "timepoint") return (a.visit_index === null ? 999 : a.visit_index) - (b.visit_index === null ? 999 : b.visit_index);
      if (sort === "assigned") return b.assigned_surgeons - a.assigned_surgeons;
      var pc = a.patient_code.localeCompare(b.patient_code);
      if (pc !== 0) return pc;
      return (a.visit_index === null ? 999 : a.visit_index) - (b.visit_index === null ? 999 : b.visit_index);
    });
    return rows;
  }

  function pairRow(p, includePatient) {
    var view = el("button", { type: "button", text: "View" }, null);
    view.addEventListener("click", function () { openPairViewer(p); });
    var edit = el("button", { type: "button", text: "Edit" });
    edit.addEventListener("click", function () { openEditModal(p); });
    var remove = el("button", { type: "button", text: "Remove" });
    remove.addEventListener("click", function () { openRemoveDialog(p); });
    var addTimepoint = el("button", { type: "button", text: "Add timepoint" });
    addTimepoint.addEventListener("click", function () { startAddTimepoint(p.patient_code); });
    var actions = el("span", { class: "row" }, [view, edit, remove, addTimepoint]);
    var cells = [
      p.visit_label || "(no timepoint)",
      p.has_ap ? "Yes" : "No",
      p.has_lateral ? "Yes" : "No",
      p.library_status,
      p.assigned_surgeons > 0 ? "Assigned (" + p.assigned_surgeons + ")" : "Unassigned",
      actions,
    ];
    if (includePatient) cells.unshift(p.patient_code);
    return cells;
  }

  function renderLibrary() {
    var content = byId("libContent");
    clear(content);
    var view = content.dataset.view || "patient";
    var cols = ["Timepoint", "AP", "Lateral", "Status", "Assignment", "Actions"];
    if (view === "all") {
      var rows = filteredPairs();
      content.appendChild(table(["Patient"].concat(cols), rows.map(function (p) { return pairRow(p, true); })));
      return;
    }
    // By patient
    var map = {};
    var order = [];
    var pairs = filteredPairs();
    for (var i = 0; i < pairs.length; i += 1) {
      var code = pairs[i].patient_code;
      if (!map[code]) { map[code] = []; order.push(code); }
      map[code].push(pairs[i]);
    }
    order.sort();
    for (var o = 0; o < order.length; o += 1) {
      var patientCode = order[o];
      var list = map[patientCode];
      var times = list.map(function (p) { return p.visit_label || "(no timepoint)"; });
      var card = el("div", { class: "patient-card" });
      var head = el("button", { type: "button", class: "patient-head" });
      head.appendChild(el("span", { text: patientCode }));
      head.appendChild(el("span", { class: "count", text: list.length + " radiograph pair" + (list.length === 1 ? "" : "s") }));
      var chips = el("span", { class: "patient-times" });
      for (var c = 0; c < times.length; c += 1) chips.appendChild(el("span", { class: "time-chip", text: times[c] }));
      head.appendChild(chips);
      var body = el("div", { class: "patient-body", hidden: content.dataset.expanded !== "true" });
      body.appendChild(table(cols, list.map(function (p) { return pairRow(p, false); })));
      head.addEventListener("click", function () { body.hidden = !body.hidden; });
      card.appendChild(head);
      card.appendChild(body);
      content.appendChild(card);
    }
    if (order.length === 0) content.appendChild(el("p", { class: "muted", text: "No radiograph pairs match the filters." }));
  }

  // ---- upload form ----
  function revokeUploadUrls() {
    if (state.upload.apUrl) URL.revokeObjectURL(state.upload.apUrl);
    if (state.upload.lateralUrl) URL.revokeObjectURL(state.upload.lateralUrl);
  }

  function setImage(side, file) {
    if (!file) return;
    if (file.size > MAX_IMAGE_BYTES) {
      setStatus(byId("upStatus"), "Image is larger than 15 MiB.", "error");
      return;
    }
    var url = URL.createObjectURL(file);
    var previous = side === "ap" ? state.upload.apUrl : state.upload.lateralUrl;
    if (previous) URL.revokeObjectURL(previous);
    state.upload[side + "File"] = file;
    state.upload[side] = file;
    state.upload[side + "Url"] = url;
    var cap = side === "ap" ? "AP" : "Lateral";
    var img = byId(side === "ap" ? "upApPreview" : "upLateralPreview");
    img.src = url;
    img.alt = cap + " radiograph preview";
    byId(side === "ap" ? "upApPreviewWrap" : "upLateralPreviewWrap").hidden = false;
    byId(side === "ap" ? "upApName" : "upLateralName").textContent = file.name + " · " + Math.round(file.size / 1024) + " KB";
    syncUploadReady();
  }

  function clearImage(side) {
    var url = side === "ap" ? state.upload.apUrl : state.upload.lateralUrl;
    if (url) URL.revokeObjectURL(url);
    state.upload[side] = null;
    state.upload[side + "Url"] = null;
    byId(side === "ap" ? "upApPreviewWrap" : "upLateralPreviewWrap").hidden = true;
    byId(side === "ap" ? "upApName" : "upLateralName").textContent = "";
    byId(side === "ap" ? "upApFile" : "upLateralFile").value = "";
    byId(side === "ap" ? "upApPreview" : "upLateralPreview").removeAttribute("src");
    syncUploadReady();
  }

  function swapImages() {
    var ap = state.upload.ap, lat = state.upload.lateral;
    var apUrl = state.upload.apUrl, latUrl = state.upload.lateralUrl;
    var apName = byId("upApName").textContent, latName = byId("upLateralName").textContent;
    state.upload.ap = lat; state.upload.lateral = ap;
    state.upload.apUrl = latUrl; state.upload.lateralUrl = apUrl;
    byId("upApPreviewWrap").hidden = !lat; byId("upLateralPreviewWrap").hidden = !ap;
    if (latUrl) byId("upApPreview").src = latUrl;
    if (apUrl) byId("upLateralPreview").src = apUrl;
    byId("upApName").textContent = latName; byId("upLateralName").textContent = apName;
    syncUploadReady();
  }

  function uploadReady() {
    var patient = byId("upPatient").value.trim();
    var tp = currentTimepoint();
    return patient !== "" && tp !== "" && !!state.upload.ap && !!state.upload.lateral;
  }

  function currentTimepoint() {
    var select = byId("upTimepoint").value;
    if (select === "__other__") return byId("upTimepointOther").value.trim();
    return select;
  }

  function syncUploadReady() {
    byId("upSubmit").disabled = !uploadReady();
  }

  function fileToBase64(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result).split(",")[1]); };
      reader.onerror = function () { reject(new Error("read")); };
      reader.readAsDataURL(file);
    });
  }

  function submitUpload(allowDuplicate, distinction) {
    if (!uploadReady()) return;
    setStatus(byId("upStatus"), "Uploading…", "info");
    byId("upSubmit").disabled = true;
    Promise.all([fileToBase64(state.upload.ap), fileToBase64(state.upload.lateral)]).then(function (b64) {
      return adminFetch("/api/admin/revised/radiographs/upload", {
        method: "POST",
        timeoutMs: 120000,
        body: {
          patientCode: byId("upPatient").value.trim(),
          timepoint: currentTimepoint(),
          postoperativeDay: byId("upPostop").value === "" ? null : num(byId("upPostop").value),
          fractureLocation: byId("upFracture").value.trim() || null,
          fixationMethod: byId("upFixation").value.trim() || null,
          notes: byId("upNotes").value.trim() || null,
          distinction: distinction || null,
          allowDuplicate: allowDuplicate === true,
          apBase64: b64[0],
          lateralBase64: b64[1],
        },
      });
    }).then(function (res) {
      byId("upSubmit").disabled = uploadReady() ? false : true;
      if (!res.ok || !res.payload) {
        setStatus(byId("upStatus"), failureMessage(res), "error");
        return;
      }
      var out = res.payload;
      if (out.imported !== true) {
        state.duplicatePending = true;
        byId("upDuplicate").hidden = false;
        byId("upDuplicateNameWrap").hidden = out.duplicate !== "patient_timepoint";
        byId("upDuplicateMessage").textContent = out.message || "Possible duplicate.";
        setStatus(byId("upStatus"), "Not uploaded — possible duplicate.", "error");
        return;
      }
      state.uploadCount += 1;
      byId("upSessionCount").textContent = state.uploadCount + " uploaded this session";
      var savedPatient = out.patient_code;
      setStatus(byId("upStatus"), "Saved " + out.patient_code + " · " + out.timepoint + ".", "ok");
      byId("upDuplicate").hidden = true;
      clearImage("ap");
      clearImage("lateral");
      byId("upPostop").value = "";
      byId("upFracture").value = "";
      byId("upFixation").value = "";
      byId("upNotes").value = "";
      byId("upPatient").value = savedPatient; // retain the patient for the next timepoint
      loadLibraryData();
    }).catch(function () {
      byId("upSubmit").disabled = false;
      setStatus(byId("upStatus"), "Upload failed.", "error");
    });
  }

  function newPatient() {
    byId("upPatient").value = "";
    byId("upPostop").value = "";
    byId("upFracture").value = "";
    byId("upFixation").value = "";
    byId("upNotes").value = "";
    byId("upTimepoint").value = "";
    byId("upTimepointOther").value = "";
    byId("upTimepointOther").hidden = true;
    clearImage("ap");
    clearImage("lateral");
    byId("upDuplicate").hidden = true;
    setStatus(byId("upStatus"), "", "");
    byId("upPatient").focus();
  }

  function startAddTimepoint(patientCode) {
    activateTab("radiographs");
    byId("upPatient").value = patientCode;
    byId("upTimepoint").value = "";
    byId("upTimepointOther").hidden = true;
    byId("uploadCard").scrollIntoView({ behavior: "smooth", block: "start" });
    byId("upTimepoint").focus();
  }

  function wireDropzone(side) {
    var zone = byId(side === "ap" ? "upApDrop" : "upLateralDrop");
    var input = byId(side === "ap" ? "upApFile" : "upLateralFile");
    zone.addEventListener("click", function (e) {
      if (e.target && e.target.tagName === "BUTTON") return;
      input.click();
    });
    zone.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); }
    });
    input.addEventListener("change", function () { if (input.files && input.files[0]) setImage(side, input.files[0]); });
    ["dragenter", "dragover"].forEach(function (name) {
      zone.addEventListener(name, function (e) { e.preventDefault(); zone.classList.add("dragover"); });
    });
    ["dragleave", "drop"].forEach(function (name) {
      zone.addEventListener(name, function (e) { e.preventDefault(); zone.classList.remove("dragover"); });
    });
    zone.addEventListener("drop", function (e) {
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) setImage(side, e.dataTransfer.files[0]);
    });
    byId(side === "ap" ? "upApRemove" : "upLateralRemove").addEventListener("click", function (e) { e.stopPropagation(); clearImage(side); });
    byId(side === "ap" ? "upApReplace" : "upLateralReplace").addEventListener("click", function (e) { e.stopPropagation(); input.click(); });
    byId(side === "ap" ? "upApEnlarge" : "upLateralEnlarge").addEventListener("click", function (e) {
      e.stopPropagation();
      var url = side === "ap" ? state.upload.apUrl : state.upload.lateralUrl;
      openLocalViewer(side === "ap" ? "AP radiograph" : "Lateral radiograph", url);
    });
  }

  // ---- pair viewer (server signed URLs) ----
  function openPairViewer(pair) {
    adminFetch("/api/admin/revised/radiographs/image", {
      method: "POST",
      body: { encounterCode: pair.encounter_code },
    }).then(function (res) {
      if (!res.ok || !res.payload) { setStatus(byId("upStatus"), failureMessage(res), "error"); return; }
      showViewer(pair.patient_code + " · " + (pair.visit_label || "(no timepoint)"), res.payload.AP, res.payload.lateral);
    });
  }

  function openLocalViewer(title, url) {
    showViewer(title, url, null);
  }

  function showViewer(title, apUrl, lateralUrl) {
    byId("viewerTitle").textContent = title || "Radiograph pair";
    fillViewer("viewerAp", apUrl);
    fillViewer("viewerLateral", lateralUrl);
    byId("viewer").hidden = false;
    byId("viewerClose").focus();
  }

  function fillViewer(containerId, url) {
    var container = byId(containerId);
    clear(container);
    if (!url) { container.appendChild(el("p", { class: "muted", text: "Not available" })); return; }
    var img = el("img", { src: url, alt: "Radiograph" });
    img.dataset.scale = "1";
    container.appendChild(img);
  }

  function viewerZoom(factor) {
    ["viewerAp", "viewerLateral"].forEach(function (id) {
      var img = byId(id).querySelector("img");
      if (!img) return;
      var scale = num(img.dataset.scale) * factor;
      scale = Math.max(0.4, Math.min(6, scale));
      img.dataset.scale = String(scale);
      img.style.transform = "scale(" + scale + ")";
    });
  }

  function viewerReset() {
    ["viewerAp", "viewerLateral"].forEach(function (id) {
      var img = byId(id).querySelector("img");
      if (!img) return;
      img.dataset.scale = "1";
      img.style.transform = "scale(1)";
    });
  }

  // ---- edit modal ----
  function openEditModal(pair) {
    var fields = [
      { key: "timepoint", label: "Timepoint", type: "text", value: pair.visit_label || "" },
      { key: "postoperativeDay", label: "Postoperative day", type: "number", value: pair.postoperative_day === null ? "" : String(pair.postoperative_day) },
      { key: "fractureLocation", label: "Fracture location", type: "text", value: pair.fracture_location || "" },
      { key: "fixationMethod", label: "Fixation method", type: "text", value: pair.fixation_method || "" },
      { key: "notes", label: "Research notes", type: "text", value: "" },
    ];
    openFormModal("Correct " + pair.patient_code + " · " + (pair.visit_label || "pair"), fields, function (values) {
      var body = { encounterCode: pair.encounter_code };
      body.timepoint = values.timepoint;
      body.postoperativeDay = values.postoperativeDay === "" ? null : num(values.postoperativeDay);
      body.fractureLocation = values.fractureLocation;
      body.fixationMethod = values.fixationMethod;
      body.notes = values.notes;
      return adminFetch("/api/admin/revised/radiographs/update", { method: "POST", body: body }).then(function (res) {
        if (!res.ok) { setStatus(byId("upStatus"), failureMessage(res), "error"); return false; }
        setStatus(byId("upStatus"), "Correction saved.", "ok");
        loadLibraryData();
        return true;
      });
    });
  }

  function openRemoveDialog(pair) {
    var showReason = pair.exposed || pair.scored;
    openConfirmDialog({
      title: "Remove " + pair.patient_code + " · " + (pair.visit_label || "pair") + "?",
      message: showReason
        ? "This pair has already been exposed or scored. It will be retired and excluded from the study; the original record is retained. Provide a reason."
        : "This pair will be removed from the study library and can no longer be assigned. The original record is retained for research integrity.",
      imageCodes: pair.encounter_code,
      reason: showReason,
    }).then(function (result) {
      if (!result) return;
      adminFetch("/api/admin/revised/radiographs/remove", {
        method: "POST",
        body: { encounterCode: pair.encounter_code, action: "remove", reason: result.reason || null, confirm: true },
      }).then(function (res) {
        if (!res.ok) { setStatus(byId("upStatus"), failureMessage(res), "error"); return; }
        setStatus(byId("upStatus"), (res.payload && res.payload.message) || "Removed.", "ok");
        loadLibraryData();
      });
    });
  }

  // ---- generic modals ----
  function openFormModal(title, fields, onSubmit) {
    var modal = el("div", { class: "modal" });
    var backdrop = el("div", { class: "modal-backdrop" });
    var body = el("div", { class: "modal-body narrow" });
    body.appendChild(el("h3", { text: title }));
    var inputs = {};
    fields.forEach(function (f) {
      var field = el("div", { class: "field" });
      field.appendChild(el("label", { for: "fmt_" + f.key, text: f.label }));
      var input = el("input", { id: "fmt_" + f.key, type: f.type || "text", value: f.value || "" });
      inputs[f.key] = input;
      field.appendChild(input);
      body.appendChild(field);
    });
    var status = el("p", { class: "status" });
    var row = el("div", { class: "row" });
    var save = el("button", { class: "primary", type: "button", text: "Save" });
    var cancel = el("button", { type: "button", text: "Cancel" });
    row.appendChild(save); row.appendChild(cancel);
    body.appendChild(status); body.appendChild(row);
    modal.appendChild(backdrop); modal.appendChild(body);
    document.body.appendChild(modal);
    function close() { document.body.removeChild(modal); }
    cancel.addEventListener("click", close);
    backdrop.addEventListener("click", close);
    save.addEventListener("click", function () {
      var values = {};
      fields.forEach(function (f) { values[f.key] = inputs[f.key].value; });
      Promise.resolve(onSubmit(values)).then(function (ok) { if (ok !== false) close(); });
    });
    inputs[fields[0].key].focus();
  }

  function openConfirmDialog(options) {
    return new Promise(function (resolve) {
      byId("confirmTitle").textContent = options.title || "Please confirm";
      byId("confirmMessage").textContent = options.message || "";
      byId("confirmReasonWrap").hidden = !options.reason;
      byId("confirmReason").value = "";
      var preview = byId("confirmPreview");
      clear(preview);
      byId("confirmDialog").hidden = false;
      function cleanup() {
        byId("confirmDialog").hidden = true;
        byId("confirmOk").onclick = null;
        byId("confirmCancel").onclick = null;
      }
      byId("confirmOk").onclick = function () {
        cleanup();
        resolve({ reason: byId("confirmReason").value.trim() });
      };
      byId("confirmCancel").onclick = function () { cleanup(); resolve(null); };
      if (options.imageCodes) {
        adminFetch("/api/admin/revised/radiographs/image", { method: "POST", body: { encounterCode: options.imageCodes } }).then(function (res) {
          if (res.ok && res.payload) {
            if (res.payload.AP) preview.appendChild(el("img", { src: res.payload.AP, alt: "AP radiograph" }));
            if (res.payload.lateral) preview.appendChild(el("img", { src: res.payload.lateral, alt: "Lateral radiograph" }));
          }
        });
      }
    });
  }

  // ----------------------------------------------------------------- Surgeons
  function loadSurgeons() {
    adminFetch("/api/admin/revised/surgeons").then(function (res) {
      if (!res.ok || !res.payload) { setStatus(byId("surgeonStatus"), failureMessage(res), "error"); return; }
      state.surgeons = res.payload.surgeons || [];
      renderSurgeons();
    });
  }

  function renderSurgeons() {
    var target = byId("surgeonTable");
    clear(target);
    var rows = state.surgeons || [];
    if (!rows.length) { target.appendChild(el("p", { class: "muted", text: "No surgeons yet. Add one above." })); return; }
    var tbody = rows.map(function (s) {
      var actions = el("span", { class: "row" });
      actions.appendChild(rowAction("Assign", function () { assignToSurgeon(s); }));
      actions.appendChild(rowAction("App link", function () { copyAppLink(s); }));
      actions.appendChild(rowAction("Reset key", function () { surgeonAction(s, "reset_key"); }));
      if (s.active) {
        actions.appendChild(rowAction("Suspend", function () { surgeonAction(s, "suspend"); }));
        actions.appendChild(rowAction("Withdraw", function () { surgeonAction(s, "withdraw"); }));
      } else {
        actions.appendChild(rowAction("Reactivate", function () { surgeonAction(s, "reactivate"); }));
      }
      actions.appendChild(rowAction("Rename", function () { renameSurgeon(s); }));
      return [
        s.full_name || s.code,
        statusBadge(s.status),
        s.enrolled_at ? String(s.enrolled_at).slice(0, 10) : "—",
        s.completed_tasks,
        s.assigned_tasks,
        progressBar(s.pct),
        s.completed_today,
        s.last_active ? String(s.last_active).slice(0, 10) : "—",
        actions,
      ];
    });
    target.appendChild(table(["Name", "Status", "Enrolled", "Completed", "Assigned", "Progress", "Today", "Last active", "Actions"], tbody));
  }

  function rowAction(label, fn) {
    var b = el("button", { type: "button", text: label });
    b.addEventListener("click", fn);
    return b;
  }

  function showOneTimeKey(name, key) {
    byId("surgeonOneTime").hidden = false;
    byId("surgeonOneTimeName").textContent = name;
    byId("surgeonOneTimeKey").textContent = key || "(unchanged)";
    byId("surgeonOneTime").dataset.name = name;
    byId("surgeonOneTime").dataset.key = key || "";
  }

  function addSurgeon() {
    var name = byId("surgeonName").value.trim();
    if (name.length < 2) { setStatus(byId("surgeonStatus"), "Enter the surgeon's display name.", "error"); return; }
    setStatus(byId("surgeonStatus"), "Adding…", "info");
    adminFetch("/api/admin/revised/surgeons/create", { method: "POST", body: { fullName: name } }).then(function (res) {
      if (!res.ok || !res.payload) { setStatus(byId("surgeonStatus"), failureMessage(res), "error"); return; }
      if (res.payload.access_key) showOneTimeKey(res.payload.full_name || name, res.payload.access_key);
      setStatus(byId("surgeonStatus"), "Surgeon added.", "ok");
      byId("surgeonName").value = "";
      loadSurgeons();
    });
  }

  function surgeonAction(surgeon, action) {
    if (action === "suspend" || action === "withdraw") {
      var verb = action === "withdraw" ? "Mark as withdrawn" : "Suspend access";
      openConfirmDialog({
        title: verb + " — " + (surgeon.full_name || surgeon.code) + "?",
        message: action === "withdraw"
          ? "The surgeon will be formally withdrawn from the study. Existing assignments and scores are preserved."
          : "The surgeon's access will be suspended. They can be reactivated later.",
      }).then(function (result) {
        if (!result) return;
        doSurgeonAction(surgeon, action);
      });
      return;
    }
    doSurgeonAction(surgeon, action);
  }

  function doSurgeonAction(surgeon, action) {
    setStatus(byId("surgeonStatus"), "Working…", "info");
    adminFetch("/api/admin/revised/surgeons/action", {
      method: "POST",
      body: { code: surgeon.code, action: action },
    }).then(function (res) {
      if (!res.ok || !res.payload) { setStatus(byId("surgeonStatus"), failureMessage(res), "error"); return; }
      if (res.payload.access_key) showOneTimeKey(surgeon.full_name || surgeon.code, res.payload.access_key);
      setStatus(byId("surgeonStatus"), "Done.", "ok");
      loadSurgeons();
    });
  }

  function copyAppLink(surgeon) {
    adminFetch("/api/admin/revised/surgeons/app-link", { method: "POST", body: { fullName: surgeon.full_name || "" } }).then(function (res) {
      if (!res.ok || !res.payload || !res.payload.url) { setStatus(byId("surgeonStatus"), "No reviewer link is configured.", "error"); return; }
      copyToClipboard(res.payload.url);
      setStatus(byId("surgeonStatus"), "App link copied to clipboard.", "ok");
    });
  }

  function renameSurgeon(surgeon) {
    openFormModal("Rename " + (surgeon.full_name || surgeon.code), [
      { key: "fullName", label: "Display name", value: surgeon.full_name || "" },
    ], function (values) {
      return adminFetch("/api/admin/revised/surgeons/action", {
        method: "POST",
        body: { code: surgeon.code, action: "rename", fullName: values.fullName },
      }).then(function (res) {
        if (!res.ok) { setStatus(byId("surgeonStatus"), failureMessage(res), "error"); return false; }
        setStatus(byId("surgeonStatus"), "Renamed.", "ok");
        loadSurgeons();
        return true;
      });
    });
  }

  function assignToSurgeon(surgeon) {
    activateTab("assignments");
    byId("assignMode").value = "enroll";
    onAssignModeChange();
    loadAssignSurgeons(function () {
      var boxes = byId("assignSurgeons").querySelectorAll("input[type=checkbox]");
      for (var i = 0; i < boxes.length; i += 1) boxes[i].checked = boxes[i].value === surgeon.code;
    });
  }

  function copyToClipboard(value) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).catch(function () {});
    }
  }

  // ----------------------------------------------------------------- Assignments
  function loadAssignments() {
    loadAssignSurgeons();
    adminFetch("/api/admin/revised/settings").then(function (res) {
      if (!res.ok || !res.payload) return;
      var s = res.payload;
      byId("assignCoverage").value = s.reviewer_coverage;
      byId("assignCore").value = s.common_core_size;
      byId("assignRepeat").value = s.repeat_proportion;
      byId("assignReserve").value = s.reserve_max_per_reviewer;
    });
    loadCoverage();
  }

  function loadAssignSurgeons(done) {
    adminFetch("/api/admin/revised/surgeons").then(function (res) {
      if (!res.ok || !res.payload) return;
      var list = (res.payload.surgeons || []).filter(function (s) { return s.active; });
      var box = byId("assignSurgeons");
      clear(box);
      list.forEach(function (s) {
        var label = el("label");
        var input = el("input", { type: "checkbox", value: s.code });
        label.appendChild(input);
        label.appendChild(document.createTextNode(s.full_name || s.code));
        box.appendChild(label);
      });
      if (done) done();
    });
  }

  function selectedSurgeons() {
    var boxes = byId("assignSurgeons").querySelectorAll("input[type=checkbox]");
    var out = [];
    for (var i = 0; i < boxes.length; i += 1) if (boxes[i].checked) out.push(boxes[i].value);
    return out;
  }

  function onAssignModeChange() {
    state.assignmentPreview = null;
    byId("assignPreview").hidden = true;
    byId("assignActivateRow").hidden = true;
    byId("assignConfirm").checked = false;
    byId("assignActivateBtn").disabled = true;
    setStatus(byId("assignStatus"), "", "");
  }

  function assignmentConfig() {
    return {
      mode: byId("assignMode").value,
      reviewerCodes: selectedSurgeons(),
      reviewerCoverage: byId("assignCoverage").value === "" ? null : num(byId("assignCoverage").value),
      commonCoreSize: byId("assignCore").value === "" ? null : num(byId("assignCore").value),
      repeatProportion: byId("assignRepeat").value === "" ? null : Number(byId("assignRepeat").value),
      reserveMaxPerReviewer: byId("assignReserve").value === "" ? null : num(byId("assignReserve").value),
    };
  }

  function previewAssignments() {
    var config = assignmentConfig();
    if (!config.reviewerCodes.length) { setStatus(byId("assignStatus"), "Select at least one surgeon.", "error"); return; }
    setStatus(byId("assignStatus"), "Computing preview…", "info");
    adminFetch("/api/admin/revised/assignments/preview", { method: "POST", body: config }).then(function (res) {
      if (!res.ok || !res.payload) { setStatus(byId("assignStatus"), failureMessage(res), "error"); return; }
      renderAssignmentPreview(res.payload, config);
    });
  }

  function renderAssignmentPreview(p, config) {
    var box = byId("assignPreview");
    clear(box);
    box.hidden = false;
    var summary = el("div", { class: "stat-bar" });
    summary.appendChild(el("span", {}, [el("b", { text: String(p.new_assignments) }), document.createTextNode(" new assignments")]));
    summary.appendChild(el("span", {}, [el("b", { text: String(p.new_tasks) }), document.createTextNode(" assessments")]));
    summary.appendChild(el("span", {}, [el("b", { text: String(p.reliability_repeats) }), document.createTextNode(" reliability repeats")]));
    summary.appendChild(el("span", {}, [el("b", { text: String(p.reserves) }), document.createTextNode(" reserves")]));
    summary.appendChild(el("span", {}, [el("b", { text: String(p.distinct_pairs_assigned) }), document.createTextNode(" pairs")]));
    box.appendChild(summary);
    box.appendChild(table(["Surgeon", "Pairs", "Estimated assessments", "Estimated days at goal"], (p.reviewers || []).map(function (r) {
      return [r.code, r.pairs, r.estimated_assessments, r.estimated_days];
    })));
    var order = p.presentation_order || {};
    box.appendChild(el("p", { class: "muted small", text: "Presentation balance — conventional first: " + num(order.conventional_first) + ", independent first: " + num(order.independent_first) + ", AP first: " + num(order.AP_first) + ", lateral first: " + num(order.lateral_first) + "." }));
    if (p.warnings && p.warnings.length) {
      var warn = el("div", { class: "notice" });
      warn.appendChild(el("strong", { text: "Before you activate:" }));
      p.warnings.forEach(function (w) { warn.appendChild(el("p", { class: "warn-inline", text: w })); });
      box.appendChild(warn);
    }
    state.assignmentPreview = { config: config, token: p.token, seed: p.seed };
    if (p.new_assignments > 0) {
      byId("assignActivateRow").hidden = false;
      setStatus(byId("assignStatus"), "Preview ready. Review it, then confirm to activate.", "info");
    } else {
      byId("assignActivateRow").hidden = true;
      setStatus(byId("assignStatus"), "Nothing to activate for this configuration.", "error");
    }
  }

  function activateAssignments() {
    if (!state.assignmentPreview) { setStatus(byId("assignStatus"), "Preview first.", "error"); return; }
    if (!byId("assignConfirm").checked) { setStatus(byId("assignStatus"), "Tick the confirmation box first.", "error"); return; }
    setStatus(byId("assignStatus"), "Activating…", "info");
    var body = { config: state.assignmentPreview.config, seed: state.assignmentPreview.seed, token: state.assignmentPreview.token, confirm: true };
    body.mode = state.assignmentPreview.config.mode;
    body.reviewerCodes = state.assignmentPreview.config.reviewerCodes;
    body.reviewerCoverage = state.assignmentPreview.config.reviewerCoverage;
    body.commonCoreSize = state.assignmentPreview.config.commonCoreSize;
    body.repeatProportion = state.assignmentPreview.config.repeatProportion;
    body.reserveMaxPerReviewer = state.assignmentPreview.config.reserveMaxPerReviewer;
    delete body.config;
    adminFetch("/api/admin/revised/assignments/activate", { method: "POST", body: body }).then(function (res) {
      if (!res.ok || !res.payload) {
        setStatus(byId("assignStatus"), res.status === 409 ? "The study changed since the preview. Preview again." : failureMessage(res), "error");
        return;
      }
      var out = res.payload;
      setStatus(byId("assignStatus"), "Activated: " + out.assignments + " assignments, " + out.tasks + " assessments, " + out.reserves + " reserves.", "ok");
      state.assignmentPreview = null;
      byId("assignActivateRow").hidden = true;
      byId("assignConfirm").checked = false;
      loadCoverage();
      state.loaded.overview = false;
    });
  }

  function loadCoverage() {
    adminFetch("/api/admin/revised/assignments/coverage").then(function (res) {
      if (!res.ok || !res.payload) { setStatus(byId("assignStatus"), failureMessage(res), "error"); return; }
      var c = res.payload;
      var bar = byId("coverageSummary");
      clear(bar);
      bar.appendChild(el("span", {}, [el("b", { text: String(num(c.unassigned)) }), document.createTextNode(" unassigned")]));
      bar.appendChild(el("span", {}, [el("b", { text: String(num(c.needing_more)) }), document.createTextNode(" need more reviewers")]));
      bar.appendChild(el("span", {}, [el("b", { text: String(num(c.at_target)) }), document.createTextNode(" at coverage target")]));
      bar.appendChild(el("span", {}, [el("b", { text: String(num(c.coverage_target)) }), document.createTextNode(" reviewers per pair")]));
      var target = byId("coverageTable");
      clear(target);
      var byCoverage = {};
      (c.pairs || []).forEach(function (p) {
        var key = p.coverage === 0 ? "Unassigned" : p.coverage >= c.coverage_target ? "At target" : p.coverage + " of " + c.coverage_target;
        byCoverage[key] = (byCoverage[key] || 0) + 1;
      });
      var rows = Object.keys(byCoverage).sort().map(function (k) { return [k, byCoverage[k]]; });
      target.appendChild(table(["Coverage", "Radiograph pairs"], rows));
      var adv = byId("coverageAdvanced");
      clear(adv);
      if (c.waiting_washout && c.waiting_washout.length) {
        adv.appendChild(el("p", { text: "Waiting for washout: " + c.waiting_washout.join(", ") + " (these surgeons are gated by the strict interval; this is expected, not an error)." }));
      } else {
        adv.appendChild(el("p", { text: "No surgeon is currently waiting on washout." }));
      }
    });
  }

  // ----------------------------------------------------------------- Exports
  function runExport(kind, format) {
    setStatus(byId("expStatus"), "Preparing " + kind.replace(/_/g, " ") + "…", "info");
    adminFetch("/api/admin/revised/exports", { method: "POST", timeoutMs: 120000, body: { kind: kind } }).then(function (res) {
      if (!res.ok || !res.payload) { setStatus(byId("expStatus"), failureMessage(res), "error"); return; }
      var payload = res.payload;
      var filename = "fracturescore-" + kind + "-" + stamp();
      if (format === "csv") {
        if (payload.snapshot) { setStatus(byId("expStatus"), "Snapshot is available as JSON only.", "error"); return; }
        var columns = payload.columns || (payload.rows && payload.rows[0] ? Object.keys(payload.rows[0]) : []);
        download(filename + ".csv", toCsv(columns, payload.rows || []), "text/csv;charset=utf-8");
        setStatus(byId("expStatus"), "Downloaded " + filename + ".csv.", "ok");
      } else {
        download(filename + ".json", JSON.stringify(payload, null, 2), "application/json");
        setStatus(byId("expStatus"), "Downloaded " + filename + ".json.", "ok");
      }
    });
  }

  // ----------------------------------------------------------------- Settings
  function loadSettings() {
    adminFetch("/api/admin/revised/settings").then(function (res) {
      if (!res.ok || !res.payload) { setStatus(byId("settingsStatus"), failureMessage(res), "error"); return; }
      var s = res.payload;
      state.settings = s;
      byId("dailyGoalInput").value = s.daily_goal;
      byId("advWashoutHours").value = s.washout_hours;
      byId("advWashoutCount").value = s.washout_unrelated_tasks;
      byId("advCoverage").value = s.reviewer_coverage;
      byId("advCore").value = s.common_core_size;
      byId("advRepeat").value = s.repeat_proportion;
      byId("advReserve").value = s.reserve_max_per_reviewer;
      var summary = byId("settingsSummary");
      clear(summary);
      var study = (state.overviewStudy || {});
      summary.appendChild(table(["Setting", "Value"], [
        ["Recommended daily goal", s.daily_goal + " assessments (never a maximum)"],
        ["Washout interval", s.washout_hours + " hours"],
        ["Unrelated assessments before a repeat", s.washout_unrelated_tasks],
        ["Reviewers per radiograph pair", s.reviewer_coverage],
        ["Common-core radiograph pairs", s.common_core_size],
        ["Reliability repeat proportion", s.repeat_proportion],
        ["Reserve capacity per surgeon", s.reserve_max_per_reviewer],
        ["Scheduling policy", s.scheduling_policy],
      ]));
      void study;
    });
  }

  function saveDailyGoal() {
    setStatus(byId("settingsStatus"), "Saving…", "info");
    adminFetch("/api/admin/revised/settings", { method: "POST", body: { daily_goal: num(byId("dailyGoalInput").value) } }).then(function (res) {
      if (!res.ok) { setStatus(byId("settingsStatus"), failureMessage(res), "error"); return; }
      setStatus(byId("settingsStatus"), "Saved.", "ok");
    });
  }

  function saveAdvanced() {
    openConfirmDialog({
      title: "Change advanced study settings?",
      message: "These settings affect the scientific protocol. Confirm that this change is intended.",
    }).then(function (result) {
      if (!result) return;
      setStatus(byId("advancedStatus"), "Saving…", "info");
      adminFetch("/api/admin/revised/settings", {
        method: "POST",
        body: {
          washout_hours: num(byId("advWashoutHours").value),
          washout_unrelated_tasks: num(byId("advWashoutCount").value),
          reviewer_coverage: num(byId("advCoverage").value),
          common_core_size: num(byId("advCore").value),
          repeat_proportion: Number(byId("advRepeat").value),
          reserve_max_per_reviewer: num(byId("advReserve").value),
        },
      }).then(function (res) {
        if (!res.ok) { setStatus(byId("advancedStatus"), failureMessage(res), "error"); return; }
        setStatus(byId("advancedStatus"), "Saved.", "ok");
        loadSettings();
      });
    });
  }

  // ----------------------------------------------------------------- wiring
  function wire() {
    byId("prodLoginForm").addEventListener("submit", signIn);
    byId("disconnectBtn").addEventListener("click", signOut);

    var tabs = ["overview", "radiographs", "surgeons", "assignments", "exports", "settings"];
    tabs.forEach(function (name) {
      byId("tabbtn-" + name).addEventListener("click", function () { activateTab(name); });
    });

    byId("qaUpload").addEventListener("click", function () { activateTab("radiographs"); byId("upPatient").focus(); });
    byId("qaAddSurgeon").addEventListener("click", function () { activateTab("surgeons"); byId("surgeonName").focus(); });
    byId("qaAssign").addEventListener("click", function () { activateTab("assignments"); });
    byId("qaDownload").addEventListener("click", function () { activateTab("exports"); });

    // Radiographs
    byId("libViewPatient").addEventListener("click", function () { setLibraryView("patient"); });
    byId("libViewAll").addEventListener("click", function () { setLibraryView("all"); });
    byId("libSearch").addEventListener("input", renderLibrary);
    byId("libTimepointFilter").addEventListener("change", renderLibrary);
    byId("libStatusFilter").addEventListener("change", renderLibrary);
    byId("libSort").addEventListener("change", renderLibrary);
    byId("libRefresh").addEventListener("click", function () { loadLibraryData(); });
    byId("libExpandAll").addEventListener("click", function () { byId("libContent").dataset.expanded = "true"; renderLibrary(); });
    byId("libCollapseAll").addEventListener("click", function () { byId("libContent").dataset.expanded = "false"; renderLibrary(); });

    byId("upTimepoint").addEventListener("change", function () {
      byId("upTimepointOther").hidden = byId("upTimepoint").value !== "__other__";
      syncUploadReady();
    });
    byId("upPatient").addEventListener("input", syncUploadReady);
    byId("upTimepointOther").addEventListener("input", syncUploadReady);
    byId("upSubmit").addEventListener("click", function () { submitUpload(false, null); });
    byId("upSwap").addEventListener("click", swapImages);
    byId("upNewPatient").addEventListener("click", newPatient);
    byId("upDuplicateForce").addEventListener("click", function () {
      var wrap = byId("upDuplicateNameWrap");
      if (wrap.hidden) { wrap.hidden = false; byId("upDuplicateName").focus(); return; }
      var name = byId("upDuplicateName").value.trim();
      if (!name) { byId("upDuplicateName").focus(); return; }
      submitUpload(false, name);
    });
    byId("upDuplicateCancel").addEventListener("click", function () { byId("upDuplicate").hidden = true; state.duplicatePending = null; });
    wireDropzone("ap");
    wireDropzone("lateral");

    // Surgeon
    byId("addSurgeonBtn").addEventListener("click", addSurgeon);
    byId("surgeonRefresh").addEventListener("click", loadSurgeons);
    byId("surgeonOneTimeCopy").addEventListener("click", function () {
      copyToClipboard(byId("surgeonOneTime").dataset.key || "");
      setStatus(byId("surgeonStatus"), "Access key copied.", "ok");
    });
    byId("surgeonOneTimeLink").addEventListener("click", function () {
      var name = byId("surgeonOneTime").dataset.name || "";
      if (state.reviewerAppUrl && name) {
        copyToClipboard(state.reviewerAppUrl + "?welcome=1#name=" + encodeURIComponent(name));
        setStatus(byId("surgeonStatus"), "App link copied.", "ok");
      } else { setStatus(byId("surgeonStatus"), "No reviewer link is configured.", "error"); }
    });
    byId("surgeonOneTimeClose").addEventListener("click", function () {
      byId("surgeonOneTime").hidden = true;
      byId("surgeonOneTimeKey").textContent = "";
      byId("surgeonOneTime").dataset.key = "";
      byId("surgeonOneTime").dataset.name = "";
    });

    // Assignments
    byId("assignMode").addEventListener("change", onAssignModeChange);
    byId("assignPreviewBtn").addEventListener("click", previewAssignments);
    byId("assignConfirm").addEventListener("change", function () {
      byId("assignActivateBtn").disabled = !(state.assignmentPreview && byId("assignConfirm").checked);
    });
    byId("assignActivateBtn").addEventListener("click", activateAssignments);
    byId("coverageRefresh").addEventListener("click", loadCoverage);

    // Exports
    var exportButtons = byId("tab-exports").querySelectorAll("button[data-export]");
    for (var e = 0; e < exportButtons.length; e += 1) {
      (function (btn) {
        btn.addEventListener("click", function () { runExport(btn.dataset.export, btn.dataset.format); });
      })(exportButtons[e]);
    }

    // Settings
    byId("saveDailyGoalBtn").addEventListener("click", saveDailyGoal);
    byId("saveAdvancedBtn").addEventListener("click", saveAdvanced);
    byId("settingsRefresh").addEventListener("click", loadSettings);

    // Viewer / modals
    byId("viewerClose").addEventListener("click", function () { byId("viewer").hidden = true; });
    byId("viewer").querySelector("[data-close=viewer]").addEventListener("click", function () { byId("viewer").hidden = true; });
    byId("viewerZoomIn").addEventListener("click", function () { viewerZoom(1.25); });
    byId("viewerZoomOut").addEventListener("click", function () { viewerZoom(0.8); });
    byId("viewerReset").addEventListener("click", viewerReset);
    byId("confirmDialog").querySelector("[data-close=confirmDialog]").addEventListener("click", function () {
      byId("confirmDialog").hidden = true;
    });
  }

  function setLibraryView(view) {
    var content = byId("libContent");
    content.dataset.view = view;
    byId("libViewPatient").setAttribute("aria-pressed", view === "patient" ? "true" : "false");
    byId("libViewAll").setAttribute("aria-pressed", view === "all" ? "true" : "false");
    byId("libViewPatient").className = view === "patient" ? "primary" : "";
    byId("libViewAll").className = view === "all" ? "primary" : "";
    renderLibrary();
  }

  function boot() {
    byId("libContent").dataset.view = "patient";
    wire();
    applyEnvironment();
    if (!resolveRuntime()) return;
    byId("sessionView").hidden = false;
    byId("productionSession").hidden = false;
    state.runtime.restoreSession().then(function (result) {
      if (result && result.ok === true) enterConsole();
    }, function () {});
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
    else boot();
  }

  root.FSAdminApp = { boot: boot, state: state };
})(typeof globalThis !== "undefined" ? globalThis : this);
