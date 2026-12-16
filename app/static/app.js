(function () {
  "use strict";

  function $(id) { return document.getElementById(id); }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  var statusEl = $("status");
  var searchEl = $("bus-search");
  var suggestEl = $("bus-suggest");
  var tagsRow = $("tags-row");
  var tagsEl = $("tags");
  var listEl = $("list");
  var listSummary = $("list-summary");
  var listItems = $("list-items");
  var infoEl = $("info");
  var shareEl = $("share");
  var shareOpen = $("share-open");
  var routePick = $("route-pick");
  var routeOther = $("route-other");
  var shareSetup = $("share-setup");
  var shareLive = $("share-live");
  var shareStatus = $("share-status");
  var shareError = $("share-error");
  var nearEl = $("near");
  var nearSummary = $("near-summary");
  var nearList = $("near-list");
  var nearError = $("near-error");
  var nearRadius = $("near-radius");
  var nearClear = $("near-clear");
  var hintEl = $("stops-hint");
  var alertsEl = $("alerts");
  var alertsOpen = $("alerts-open");
  var favsEl = $("favs");
  var infoFav = $("info-fav");
  var pickEl = $("system-pick");
  var systemOpen = $("system-open");

  var STOPS_MIN_ZOOM = 14;
  var TAGS_KEY = "busTrackerTags";
  var FAVS_KEY = "busTrackerFavs";
  var MAX_FAVS = 30;
  var LAYERS_KEY = "busTrackerLayers";
  var SYSTEM_KEY = "busTrackerSystem";
  var MAX_TAGS = 20;
  // Route lines and the tags that go with them each get their own colour.
  var PALETTE = ["#d55e00", "#0072b2", "#009e73", "#c2185b", "#7b3fa0", "#00838f", "#8d5524", "#5d6d00"];

  var useMph = /^en-US/i.test(navigator.language || "");
  var config = null;
  var map = null;
  var markers = {};
  var buses = [];
  var routes = [];
  var routeNames = {};
  var selectedId = null;
  var tags = []; // buses the person chose to see: {type: "route" | "bus", value}
  var fitPending = false;
  var systems = [];
  var system = null; // the transit system being shown: {id, name, center, zoom, ...}
  var layers = { buses: true, stops: false };
  var near = null; // where the person is: {lat, lon, radius}
  var youMarker = null;
  var tripState = { from: null, to: null, journeys: [], selected: 0, handles: [], pins: [], picking: null, retry: null, now: 0 };
  var routeCounts = {}; // route -> how many buses it has in all (the list on screen may hold fewer)
  var coverBox = null; // the area the last request covered, when it was for the map view
  var lastRequestKey = "";
  var pollSeq = 0;
  var busTimer = null;
  var favs = { routes: [], stops: [] };
  var infoKind = null; // what the info panel shows: {type: "stop", stop} or {type: "route", route}
  var stopFilterKey = "";
  var arrivalsTimer = null;
  var arrivalsFor = null;
  var alertsData = [];
  var alertsTimer = null;
  var routeLines = {}; // route -> {handles, retry, system}: lines drawn for chosen routes
  var lineCache = {}; // "system|route" -> lines already fetched
  var picking = false;
  var last = { serverTime: null, updated: null, mode: "demo", agency: "", notes: [], feedOk: true, feedError: "" };

  // ---------------------------------------------------------------- wording

  function ago(seconds) {
    if (seconds === null || seconds === undefined) return "a while ago";
    if (seconds < 5) return "just now";
    if (seconds < 90) return Math.round(seconds) + " seconds ago";
    if (seconds < 5400) return Math.round(seconds / 60) + " minutes ago";
    return Math.round(seconds / 3600) + " hours ago";
  }

  function speedText(metersPerSecond) {
    if (metersPerSecond === null || metersPerSecond === undefined) return "";
    var value = useMph ? metersPerSecond * 2.23694 : metersPerSecond * 3.6;
    var unit = useMph ? "mph" : "km/h";
    return value < 1 ? "Stopped." : "Moving at " + Math.round(value) + " " + unit + ".";
  }

  function distText(meters) {
    if (useMph) {
      var miles = meters / 1609.34;
      return miles < 0.1 ? Math.round((meters * 3.281) / 10) * 10 + " ft" : miles.toFixed(1) + " mi";
    }
    return meters < 1000 ? Math.round(meters / 10) * 10 + " m" : (meters / 1000).toFixed(1) + " km";
  }

  function distanceM(lat1, lon1, lat2, lon2) {
    var rad = Math.PI / 180;
    var dLat = (lat2 - lat1) * rad;
    var dLon = (lon2 - lon1) * rad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function busName(b) {
    if (!b.route) return "Bus " + (b.label || "");
    var extra = b.label && b.label !== b.route ? " (bus " + b.label + ")" : "";
    var name = b.routeName ? " " + b.routeName : "";
    return "Route " + b.route + name + extra;
  }

  function sourceText(b) {
    if (b.source === "riders") {
      return b.riders === 1 ? "Reported by 1 rider on this bus." : "Reported by " + b.riders + " riders on this bus.";
    }
    if (last.mode === "demo") return "Simulated bus.";
    return b.riders > 0
      ? "Position from the agency's feed, confirmed by " + b.riders + (b.riders === 1 ? " rider." : " riders.")
      : "Position from the agency's feed.";
  }

  function systemQuery() { return system && system.id ? "system=" + encodeURIComponent(system.id) : ""; }

  // ---------------------------------------------------------------- header status

  function renderStatus() {
    var line;
    if (last.mode === "demo") {
      line = "Demo mode: simulated buses";
    } else if (!last.feedOk) {
      line = "The agency's feed is not responding" + (last.feedError ? ": " + last.feedError.replace(/^The (agency's )?feed /, "").replace(/\.$/, "") : "");
    } else {
      var age = last.updated === null ? null : Math.max(0, last.serverTime - last.updated);
      line = (last.agency ? "Live from " + last.agency : "Live bus positions") + ", updated " + ago(age);
    }
    if (!layers.buses) {
      statusEl.textContent = line + ". Buses are turned off.";
      return;
    }
    var visible = buses.filter(isShown);
    line += ". " + (visible.length === 1 ? "1 bus" : visible.length + " buses") + " on the map.";
    if (tags.length && !visible.length) line += " None of your chosen buses are reporting right now.";
    statusEl.textContent = line;
  }

  // ---------------------------------------------------------------- markers

  function makeMarker(id) {
    var button = el("button", "bus");
    button.type = "button";
    button.appendChild(el("span", "arrow"));
    button.appendChild(el("span", "name"));
    button.addEventListener("click", function () { select(id, true); });
    return button;
  }

  function updateMarker(b) {
    var m = markers[b.id];
    var fresh = !m;
    if (fresh) {
      var button = makeMarker(b.id);
      m = { el: button, handle: map.addMarker(button, b.lat, b.lon), timer: null };
      markers[b.id] = m;
    } else {
      m.el.classList.add("glide");
      clearTimeout(m.timer);
      m.timer = setTimeout(function () { m.el.classList.remove("glide"); }, 1200);
      m.handle.setLatLng(b.lat, b.lon);
    }
    var node = m.el;
    node.classList.toggle("riders", b.source === "riders");
    node.classList.toggle("stale", b.age > 60);
    node.classList.toggle("selected", b.id === selectedId);
    var label = (b.route || b.label || "?").slice(0, 4);
    node.querySelector(".name").textContent = label;
    node.classList.toggle("long", label.length > 2);
    var arrow = node.querySelector(".arrow");
    arrow.hidden = b.bearing === null;
    if (b.bearing !== null) arrow.style.transform = "rotate(" + b.bearing + "deg)";
    node.setAttribute("aria-label", busName(b) + ". " + sourceText(b) + " Updated " + ago(b.age) + ".");
    tint(b);
    m.handle.setHidden(!isShown(b));
  }

  // Buses on a chosen route get a ring in the same colour as the route's line and tag.
  function tint(b) {
    var m = markers[b.id];
    if (!m) return;
    var color = b.route ? routeColor(b.route) : "";
    m.el.classList.toggle("tinted", !!color);
    if (color) m.el.style.setProperty("--route", color);
    else m.el.style.removeProperty("--route");
  }

  function clearBuses() {
    Object.keys(markers).forEach(function (id) { markers[id].handle.remove(); });
    markers = {};
    buses = [];
    routes = [];
    routeNames = {};
    selectedId = null;
    infoEl.hidden = true;
    renderRoutes();
    renderList();
    renderNear();
  }

  // ---------------------------------------------------------------- details and list

  function clearSelection() {
    selectedId = null;
    Object.keys(markers).forEach(function (key) { markers[key].el.classList.remove("selected"); });
    Object.keys(stopMarkers).forEach(function (key) { stopMarkers[key].el.classList.remove("selected"); });
  }

  function select(id, center) {
    var b = buses.filter(function (x) { return x.id === id; })[0];
    if (!b) { infoEl.hidden = true; return; }
    clearSelection();
    selectedId = id;
    if (markers[id]) markers[id].el.classList.add("selected");
    shareEl.hidden = true;
    nearEl.hidden = true;
    alertsEl.hidden = true;
    closeTrip();
    clearArrivals();
    $("info-title").textContent = busName(b);
    $("info-source").textContent = sourceText(b);
    $("info-detail").textContent = ("Updated " + ago(b.age) + ". " + speedText(b.speed)).trim();
    infoEl.hidden = false;
    infoKind = b.route ? { type: "route", route: b.route } : null;
    renderInfoFav();
    if (center) map.setView(b.lat, b.lon);
  }

  function selectStop(stop) {
    clearSelection();
    if (stopMarkers[stop.id]) stopMarkers[stop.id].el.classList.add("selected");
    shareEl.hidden = true;
    nearEl.hidden = true;
    alertsEl.hidden = true;
    closeTrip();
    $("info-title").textContent = stop.name;
    $("info-source").textContent = "Bus stop";
    $("info-detail").textContent = stop.code ? "Stop number " + stop.code + "." : "";
    infoEl.hidden = false;
    infoKind = { type: "stop", stop: stop };
    renderInfoFav();
    showArrivals(stop);
  }

  // ---------------------------------------------------------------- favorites

  function favsKey() { return FAVS_KEY + (system && system.id ? ":" + system.id : ""); }

  function loadFavs() {
    var out = { routes: [], stops: [] };
    try {
      var raw = JSON.parse(localStorage.getItem(favsKey()) || "{}");
      if (raw && Array.isArray(raw.routes)) {
        out.routes = raw.routes.filter(function (r) { return typeof r === "string" && r.length > 0 && r.length <= 40; }).slice(0, MAX_FAVS);
      }
      if (raw && Array.isArray(raw.stops)) {
        out.stops = raw.stops.filter(function (x) {
          return x && typeof x.id === "string" && typeof x.name === "string" && isFinite(x.lat) && isFinite(x.lon);
        }).slice(0, MAX_FAVS).map(function (x) {
          return { id: x.id.slice(0, 40), name: x.name.slice(0, 80), code: typeof x.code === "string" ? x.code.slice(0, 20) : "", lat: Number(x.lat), lon: Number(x.lon) };
        });
      }
    } catch (err) { /* start empty */ }
    return out;
  }

  function saveFavs() {
    try { localStorage.setItem(favsKey(), JSON.stringify(favs)); } catch (err) { /* storage can be off */ }
  }

  function isFavRoute(route) { return favs.routes.indexOf(route) >= 0; }
  function isFavStop(id) { return favs.stops.some(function (x) { return x.id === id; }); }

  function renderInfoFav() {
    if (!infoKind) { infoFav.hidden = true; return; }
    var saved = infoKind.type === "stop" ? isFavStop(infoKind.stop.id) : isFavRoute(infoKind.route);
    var what = infoKind.type === "stop" ? "this stop" : "route " + infoKind.route;
    infoFav.textContent = saved ? "★ Saved. Tap to remove" : "☆ Save " + what + " as favorite";
    infoFav.setAttribute("aria-pressed", saved ? "true" : "false");
    infoFav.hidden = false;
  }

  infoFav.addEventListener("click", function () {
    if (!infoKind) return;
    if (infoKind.type === "stop") {
      var s = infoKind.stop;
      if (isFavStop(s.id)) favs.stops = favs.stops.filter(function (x) { return x.id !== s.id; });
      else if (favs.stops.length < MAX_FAVS) favs.stops.push({ id: s.id, name: s.name, code: s.code || "", lat: s.lat, lon: s.lon });
    } else {
      var r = infoKind.route;
      if (isFavRoute(r)) favs.routes = favs.routes.filter(function (x) { return x !== r; });
      else if (favs.routes.length < MAX_FAVS) favs.routes.push(r);
    }
    saveFavs();
    renderInfoFav();
    if (!favsEl.hidden) renderFavs();
  });

  function favRow(label, onGo, onRemove, removeLabel) {
    var item = el("li");
    var go = el("button", "action alt fav-go", label);
    go.type = "button";
    go.addEventListener("click", onGo);
    var rm = el("button", "plain fav-remove", "Remove");
    rm.type = "button";
    rm.setAttribute("aria-label", removeLabel);
    rm.addEventListener("click", onRemove);
    item.appendChild(go);
    item.appendChild(rm);
    return item;
  }

  function renderFavs() {
    var rl = $("favs-routes"), sl = $("favs-stops");
    rl.textContent = "";
    sl.textContent = "";
    favs.routes.forEach(function (r) {
      var shown = hasTag("route", r);
      rl.appendChild(favRow("Route " + r + (routeNames[r] ? " " + routeNames[r] : "") + (shown ? " (on the map)" : ""), function () {
        if (!hasTag("route", r)) addTag({ type: "route", value: r });
        favsEl.hidden = true;
      }, function () {
        favs.routes = favs.routes.filter(function (x) { return x !== r; });
        saveFavs(); renderFavs(); renderInfoFav();
      }, "Remove route " + r + " from favorites"));
    });
    favs.stops.forEach(function (st) {
      sl.appendChild(favRow(st.name + (st.code ? " (" + st.code + ")" : ""), function () {
        favsEl.hidden = true;
        if (!layers.stops) { layers.stops = true; saveLayers(); renderLayers(); }
        map.setView(st.lat, st.lon, Math.max(STOPS_MIN_ZOOM + 1, map.zoom));
        selectStop(st);
        refreshStops();
      }, function () {
        favs.stops = favs.stops.filter(function (x) { return x.id !== st.id; });
        saveFavs(); renderFavs(); renderInfoFav();
      }, "Remove stop " + st.name + " from favorites"));
    });
    $("favs-routes-title").hidden = !favs.routes.length;
    $("favs-stops-title").hidden = !favs.stops.length;
    $("favs-empty").hidden = !!(favs.routes.length || favs.stops.length);
  }

  $("favs-open").addEventListener("click", function () {
    infoEl.hidden = true;
    shareEl.hidden = true;
    nearEl.hidden = true;
    alertsEl.hidden = true;
    closeTrip();
    clearArrivals();
    favsEl.hidden = !favsEl.hidden;
    if (!favsEl.hidden) renderFavs();
  });
  $("favs-close").addEventListener("click", function () { favsEl.hidden = true; });

  // ---------------------------------------------------------------- next arrivals at a stop

  function clearArrivals() {
    clearInterval(arrivalsTimer);
    arrivalsTimer = null;
    arrivalsFor = null;
    $("arrivals-title").hidden = true;
    $("info-arrivals").hidden = true;
    $("info-arrivals").textContent = "";
  }

  function renderArrivals(data) {
    var list = $("info-arrivals");
    list.textContent = "";
    var message = null;
    if (data.state === "off") message = "Arrival times are not available for " + (system ? system.name : "this system") + " yet.";
    else if (data.state !== "ok") message = "Arrival times could not be loaded right now.";
    else if (!data.arrivals.length) message = "No buses are due here soon.";
    if (message) {
      list.appendChild(el("li", "none", message));
    } else {
      data.arrivals.forEach(function (a) {
        var item = el("li");
        item.appendChild(el("span", "", "Route " + a.route + (a.routeName ? " " + a.routeName : "")));
        var when = el("span", "when", a.minutes === 0 ? "due now" : "in " + a.minutes + " min");
        if (a.delayMinutes !== null && a.delayMinutes >= 2) when.appendChild(el("span", "late", " " + a.delayMinutes + " min late"));
        item.appendChild(when);
        list.appendChild(item);
      });
    }
    $("arrivals-title").hidden = false;
    list.hidden = false;
  }

  function loadArrivals(stopId) {
    fetch("/api/arrivals?" + systemQuery() + "&stop=" + encodeURIComponent(stopId), { cache: "no-store" })
      .then(function (response) { return response.ok ? response.json() : { state: "error", arrivals: [] }; })
      .then(function (data) { if (arrivalsFor === stopId) renderArrivals(data); })
      .catch(function () { if (arrivalsFor === stopId) renderArrivals({ state: "error", arrivals: [] }); });
  }

  function showArrivals(stop) {
    clearArrivals();
    arrivalsFor = stop.id;
    loadArrivals(stop.id);
    arrivalsTimer = setInterval(function () { loadArrivals(stop.id); }, 15000);
  }

  // ---------------------------------------------------------------- service alerts

  function chosenRoutes() {
    return tags.filter(function (t) { return t.type === "route"; }).map(function (t) { return t.value; });
  }

  function alertIsMine(a) {
    var mine = chosenRoutes();
    return a.routes.some(function (r) { return mine.indexOf(r) >= 0; });
  }

  function renderAlertsBadge() {
    var count = alertsData.length;
    alertsOpen.hidden = !count;
    if (!count) { alertsEl.hidden = true; return; }
    var mine = alertsData.filter(alertIsMine).length;
    alertsOpen.textContent = (count === 1 ? "1 service alert" : count + " service alerts") + (mine ? " (" + mine + " on your routes)" : "");
  }

  function renderAlerts() {
    var list = $("alerts-list");
    list.textContent = "";
    var sorted = alertsData.slice().sort(function (a, b) { return Number(alertIsMine(b)) - Number(alertIsMine(a)); });
    sorted.forEach(function (a) {
      var item = el("li", alertIsMine(a) ? "mine" : "");
      if (alertIsMine(a)) item.appendChild(el("span", "mine-tag", "On a route you chose"));
      item.appendChild(el("strong", "", a.header || "Service alert"));
      if (a.routes.length) item.appendChild(el("span", "routes", "Routes: " + a.routes.join(", ")));
      if (a.description) item.appendChild(el("p", "", a.description));
      list.appendChild(item);
    });
  }

  function loadAlerts() {
    if (!system) return;
    var wanted = system.id;
    fetch("/api/alerts?" + systemQuery(), { cache: "no-store" })
      .then(function (response) { return response.ok ? response.json() : { alerts: [] }; })
      .then(function (data) {
        if (!system || system.id !== wanted) return;
        alertsData = data.state === "ok" ? data.alerts : [];
        renderAlertsBadge();
        if (!alertsEl.hidden) renderAlerts();
      })
      .catch(function () { /* alerts are an extra: stay quiet if they cannot load */ });
  }

  alertsOpen.addEventListener("click", function () {
    infoEl.hidden = true;
    shareEl.hidden = true;
    nearEl.hidden = true;
    clearArrivals();
    alertsEl.hidden = !alertsEl.hidden;
    if (!alertsEl.hidden) renderAlerts();
  });
  $("alerts-close").addEventListener("click", function () { alertsEl.hidden = true; });

  // One row in a list of buses: a small route sign, the name, and a quiet second line.
  function busRow(b, detail, onPick) {
    var item = el("li");
    var button = el("button", "bus-row");
    button.type = "button";
    var sign = el("span", "sign", (b.route || b.label || "?").slice(0, 4));
    sign.classList.toggle("riders", b.source === "riders");
    var text = el("span", "what");
    text.appendChild(el("span", "title", busName(b)));
    text.appendChild(el("small", "", detail));
    button.appendChild(sign);
    button.appendChild(text);
    button.addEventListener("click", onPick);
    item.appendChild(button);
    return item;
  }

  function renderList() {
    var shown = buses.filter(isShown);
    listSummary.textContent = "Bus list (" + shown.length + ")";
    listItems.textContent = "";
    if (!shown.length) {
      listItems.appendChild(el("li", "empty", layers.buses ? "No buses reported right now." : "Buses are turned off."));
      return;
    }
    shown.slice(0, 200).forEach(function (b) {
      var detail = (b.source === "riders" ? "Reported by riders" : "Agency feed") + " \u00B7 " + ago(b.age);
      listItems.appendChild(busRow(b, detail, function () { select(b.id, true); }));
    });
    if (shown.length > 200) listItems.appendChild(el("li", "empty", "And " + (shown.length - 200) + " more. Search for a route to narrow it down."));
  }

  var routeKey = "";

  function renderRoutes() {
    var pick = routePick.dataset.touched ? routePick.value : "";
    routePick.textContent = "";
    routes.forEach(function (r) {
      var o = el("option", "", "Route " + r + (routeNames[r] ? " " + routeNames[r] : ""));
      o.value = r;
      routePick.appendChild(o);
    });
    var other = el("option", "", routes.length ? "Another route" : "Type the route");
    other.value = "__other";
    routePick.appendChild(other);
    var known = routes.indexOf(pick) >= 0 || pick === "__other";
    routePick.value = known ? pick : (routes[0] || "__other");
    routeOther.hidden = routePick.value !== "__other";
  }

  function applyData(data) {
    last = {
      serverTime: data.serverTime,
      updated: data.updated,
      mode: data.mode,
      agency: data.agency,
      notes: data.notes || [],
      feedOk: data.feedOk,
      feedError: data.feedError || "",
    };
    buses = data.buses || [];
    routeNames = data.routeNames || {};
    routeCounts = data.routeCounts || {};
    var key = (data.routes || []).join("\u0000") + "|" + JSON.stringify(routeNames);
    if (key !== routeKey) { routeKey = key; routes = data.routes || []; renderRoutes(); }
    var seen = {};
    buses.forEach(function (b) { seen[b.id] = true; updateMarker(b); });
    Object.keys(markers).forEach(function (id) {
      if (!seen[id]) {
        markers[id].handle.remove();
        delete markers[id];
        if (selectedId === id) { selectedId = null; infoEl.hidden = true; }
      }
    });
    renderStatus();
    renderList();
    renderNear();
    if (fitPending && buses.length) { fitPending = false; fitToShown(); }
    if (selectedId) select(selectedId, false);
    if (last.notes.length && last.mode !== "demo") statusEl.textContent += " " + last.notes[0];
  }

  // ---------------------------------------------------------------- loading

  // Ask only for the buses that matter: the chosen routes, the area around you, or what is in view.
  // That keeps each refresh small, which matters on a phone.
  function busRequest() {
    var parts = [];
    if (systemQuery()) parts.push(systemQuery());
    var key = "all";
    var box = null;
    if (tags.length && tags.every(function (t) { return t.type === "route"; })) {
      var list = tags.map(function (t) { return t.value; });
      parts.push("routes=" + encodeURIComponent(list.join(",")));
      key = "routes:" + list.join("\u0000");
    } else if (!tags.length && near) {
      var d = (near.radius / 111320) * 1.5;
      var dl = d / Math.max(0.2, Math.cos((near.lat * Math.PI) / 180));
      box = { south: near.lat - d, west: near.lon - dl, north: near.lat + d, east: near.lon + dl };
      key = "near:" + near.lat.toFixed(4) + "," + near.lon.toFixed(4) + "," + near.radius;
    } else if (!tags.length && map) {
      var b = map.getBounds();
      var padLat = (b.north - b.south) * 0.4;
      var padLon = (b.east - b.west) * 0.4;
      box = { south: b.south - padLat, west: b.west - padLon, north: b.north + padLat, east: b.east + padLon };
      key = "view";
    }
    if (box) {
      ["south", "west", "north", "east"].forEach(function (k) { parts.push(k + "=" + box[k].toFixed(5)); });
    }
    return { query: parts.join("&"), key: key, box: key === "view" ? box : null };
  }

  function poll() {
    if (!system) return;
    var wanted = system.id;
    var request = busRequest();
    var mine = ++pollSeq;
    lastRequestKey = request.key;
    coverBox = request.box;
    fetch("/api/buses" + (request.query ? "?" + request.query : ""), { cache: "no-store" })
      .then(function (response) {
        if (response.status === 429) throw new Error("The map is refreshing too often. Retrying shortly.");
        if (!response.ok) throw new Error("Could not load buses. Retrying shortly.");
        return response.json();
      })
      .then(function (data) {
        if (!system || system.id !== wanted || mine !== pollSeq) return; // switched system, or a newer request is out
        applyData(data);
      })
      .catch(function (err) { if (mine === pollSeq) statusEl.textContent = err.message || "Could not load buses. Retrying shortly."; });
  }

  // When the map moves outside the area already loaded, load the new area.
  function scheduleBuses() {
    clearTimeout(busTimer);
    busTimer = setTimeout(function () {
      if (!map || !system || lastRequestKey !== "view" || !coverBox) return;
      var v = map.getBounds();
      if (v.south < coverBox.south || v.north > coverBox.north || v.west < coverBox.west || v.east > coverBox.east) poll();
    }, 500);
  }

  // ---------------------------------------------------------------- layers: buses and stops

  function loadLayers() {
    try {
      var saved = JSON.parse(localStorage.getItem(LAYERS_KEY) || "{}");
      return { buses: saved.buses !== false, stops: saved.stops === true };
    } catch (err) {
      return { buses: true, stops: false };
    }
  }

  function saveLayers() {
    try { localStorage.setItem(LAYERS_KEY, JSON.stringify(layers)); } catch (err) { /* storage can be off */ }
  }

  function renderLayers() {
    $("layer-buses").setAttribute("aria-pressed", layers.buses ? "true" : "false");
    $("layer-stops").setAttribute("aria-pressed", layers.stops ? "true" : "false");
  }

  var stopMarkers = {};
  var stopToken = 0;
  var stopTimer = null;
  var stopRetry = null;

  function setHint(text) {
    hintEl.textContent = text || "";
    hintEl.hidden = !text;
  }

  function removeStopMarkers(keepIds) {
    Object.keys(stopMarkers).forEach(function (id) {
      if (keepIds && keepIds[id]) return;
      stopMarkers[id].handle.remove();
      delete stopMarkers[id];
    });
  }

  function addStop(stop) {
    var button = el("button", "stop");
    button.type = "button";
    button.setAttribute("aria-label", "Bus stop: " + stop.name);
    button.addEventListener("click", function () { selectStop(stop); });
    stopMarkers[stop.id] = { el: button, handle: map.addMarker(button, stop.lat, stop.lon), stop: stop };
  }

  function drawStops(data) {
    if (data.state === "loading") {
      setHint(tags.length ? "Loading the stops for your routes..." : "Loading the stops...");
      stopRetry = setTimeout(refreshStops, 4000);
      return;
    }
    if (data.state === "off") {
      removeStopMarkers();
      setHint("Stops are not available for " + (system ? system.name : "this system") + " yet.");
      return;
    }
    if (data.state === "failed") {
      removeStopMarkers();
      setHint("The stops could not be loaded right now. Trying again soon.");
      stopRetry = setTimeout(refreshStops, 60000);
      return;
    }
    var keep = {};
    data.stops.forEach(function (stop) {
      keep[stop.id] = true;
      if (!stopMarkers[stop.id]) addStop(stop);
    });
    removeStopMarkers(keep);
    if (data.truncated) setHint("Showing the stops nearest the middle. Zoom in to see more.");
    else if (!data.stops.length) setHint(data.filtered ? "No stops on your chosen routes in this view." : "No stops in this view.");
    else setHint("");
  }

  // The routes whose stops to show: the chosen routes, plus the route of each chosen bus.
  function stopRoutes() {
    var routes = [];
    for (var i = 0; i < tags.length; i++) {
      var t = tags[i], r = t.value;
      if (t.type === "bus") {
        var b = buses.filter(function (x) { return x.label === t.value; })[0];
        r = b && b.route;
      }
      if (!r) return []; // a tag with no known route: show every stop rather than hide some wrongly
      if (routes.indexOf(r) < 0) routes.push(r);
    }
    return routes;
  }

  function refreshStops() {
    clearTimeout(stopTimer);
    clearTimeout(stopRetry);
    if (!map || !system) return;
    if (!layers.stops) { stopToken += 1; removeStopMarkers(); setHint(""); return; }
    if (map.zoom < STOPS_MIN_ZOOM) {
      stopToken += 1;
      removeStopMarkers();
      setHint("Zoom in to see stops.");
      return;
    }
    var b = map.getBounds();
    var mine = ++stopToken;
    var query = ["south", "west", "north", "east"].map(function (k) { return k + "=" + b[k].toFixed(5); }).join("&");
    var only = stopRoutes();
    if (only.length) query += "&routes=" + encodeURIComponent(only.join(","));
    // A different route choice means the stops on screen are the wrong ones: clear them now,
    // so nothing stale stays while the new answer is loading.
    var filterKey = only.slice().sort().join(",");
    if (filterKey !== stopFilterKey) { stopFilterKey = filterKey; removeStopMarkers(); }
    fetch("/api/stops?" + systemQuery() + "&" + query, { cache: "no-store" })
      .then(function (response) {
        if (response.status === 429) { stopRetry = setTimeout(refreshStops, 15000); return null; }
        if (!response.ok) throw new Error("stops");
        return response.json();
      })
      .then(function (data) { if (data && mine === stopToken) drawStops(data); })
      .catch(function () { if (mine === stopToken) setHint("The stops could not be loaded right now."); });
  }

  function scheduleStops() {
    clearTimeout(stopTimer);
    stopTimer = setTimeout(refreshStops, 600);
  }

  $("layer-buses").addEventListener("click", function () {
    layers.buses = !layers.buses;
    saveLayers();
    renderLayers();
    applyFilter(false);
    renderNear();
  });

  $("layer-stops").addEventListener("click", function () {
    layers.stops = !layers.stops;
    saveLayers();
    renderLayers();
    refreshStops();
  });

  // ---------------------------------------------------------------- choosing a transit system

  function savedSystem() {
    try { return localStorage.getItem(SYSTEM_KEY) || ""; } catch (err) { return ""; }
  }

  function systemById(id) {
    return systems.filter(function (s) { return s.id === id; })[0] || null;
  }

  function hidePicker() {
    pickEl.hidden = true;
    document.body.classList.remove("has-overlay");
  }

  function showPicker() {
    var list = $("system-list");
    list.textContent = "";
    var firstAvailable = null;
    systems.forEach(function (s) {
      var item = el("li");
      var button = el("button", "system-choice");
      button.type = "button";
      button.appendChild(el("strong", "", s.name));
      if (s.city) button.appendChild(el("span", "city", s.city));
      if (!s.available) {
        button.disabled = true;
        button.appendChild(el("span", "note", s.note || "Not available yet."));
      } else {
        if (system && system.id === s.id) button.appendChild(el("span", "note", "Showing now"));
        if (!firstAvailable) firstAvailable = button;
        button.addEventListener("click", function () { chooseSystem(s, true); });
      }
      item.appendChild(button);
      list.appendChild(item);
    });
    $("system-close").hidden = !system;
    pickEl.hidden = false;
    document.body.classList.add("has-overlay");
    if (firstAvailable) firstAvailable.focus();
  }

  function chooseSystem(s, remember) {
    if (share.session) stopSharing("");
    system = s;
    if (remember) {
      try { localStorage.setItem(SYSTEM_KEY, s.id); } catch (err) { /* storage can be off */ }
    }
    clearBuses();
    clearArrivals();
    resetTrip();
    alertsData = [];
    renderAlertsBadge();
    Object.keys(routeLines).forEach(removeLine);
    tags = loadTags();
    favs = loadFavs();
    favsEl.hidden = true;
    infoKind = null;
    fitPending = tags.length > 0;
    renderTags();
    syncLines();
    shareEl.hidden = true;
    stopToken += 1;
    removeStopMarkers();
    setHint("");
    systemOpen.textContent = s.name + " ▾";
    systemOpen.setAttribute("aria-label", "Transit system: " + s.name + ". Change it.");
    systemOpen.hidden = systems.length < 2;
    statusEl.textContent = "Loading " + s.name + " buses...";
    if (map && s.center) map.setView(s.center[0], s.center[1], s.zoom);
    hidePicker();
    poll();
    refreshStops();
    loadAlerts();
  }

  systemOpen.addEventListener("click", showPicker);
  $("system-close").addEventListener("click", function () { hidePicker(); systemOpen.focus(); });

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    if (!pickEl.hidden && system) { hidePicker(); systemOpen.focus(); }
    else if (picking) stopPicking();
  });

  // ---------------------------------------------------------------- near me

  function nearRadii() { return [500, 1000, 2000]; }

  function setUpRadius() {
    nearRadius.textContent = "";
    nearRadii().forEach(function (m) {
      var o = el("option", "", distText(m));
      o.value = String(m);
      nearRadius.appendChild(o);
    });
    nearRadius.value = "1000";
  }

  function showNearError(text) {
    nearError.textContent = text || "";
    nearError.hidden = !text;
  }

  function stopPicking() {
    picking = false;
    if (map) map.onTap = null;
    $("map").classList.remove("picking");
    $("near-pick").textContent = "Pick a spot on the map";
  }

  function fitNearArea() {
    var dLat = (near.radius / 111320) * 1.15;
    var dLon = dLat / Math.max(0.2, Math.cos((near.lat * Math.PI) / 180));
    map.fitBounds(near.lat - dLat, near.lon - dLon, near.lat + dLat, near.lon + dLon);
  }

  function setNear(lat, lon) {
    near = { lat: lat, lon: lon, radius: Number(nearRadius.value) || 1000 };
    if (!youMarker) {
      var dot = el("div", "you");
      dot.setAttribute("role", "img");
      dot.setAttribute("aria-label", "Your chosen location");
      youMarker = map.addMarker(dot, lat, lon);
    } else {
      youMarker.setLatLng(lat, lon);
    }
    showNearError("");
    fitNearArea();
    applyFilter(false);
    renderNear();
  }

  function clearNear() {
    near = null;
    if (youMarker) { youMarker.remove(); youMarker = null; }
    stopPicking();
    applyFilter(false);
    renderNear();
  }

  function renderNear() {
    nearList.textContent = "";
    nearClear.hidden = !near;
    if (!near) {
      nearSummary.textContent = "Choose where you are to see the buses around you.";
      return;
    }
    if (!layers.buses) {
      nearSummary.textContent = "Buses are turned off. Turn on Buses at the top to see them.";
      return;
    }
    var around = buses.filter(isShown).map(function (b) {
      return { bus: b, meters: distanceM(b.lat, b.lon, near.lat, near.lon) };
    }).sort(function (a, b) { return a.meters - b.meters; });
    var within = "within " + distText(near.radius);
    nearSummary.textContent = around.length
      ? (around.length === 1 ? "1 bus " : around.length + " buses ") + within + ". The closest first:"
      : "No buses " + within + " right now. Try a bigger distance.";
    around.slice(0, 8).forEach(function (entry) {
      nearList.appendChild(busRow(entry.bus, distText(entry.meters) + " away", function () { select(entry.bus.id, true); }));
    });
  }

  $("near-open").addEventListener("click", function () {
    infoEl.hidden = true;
    shareEl.hidden = true;
    alertsEl.hidden = true;
    closeTrip();
    favsEl.hidden = true;
    clearArrivals();
    nearEl.hidden = !nearEl.hidden;
    if (!nearEl.hidden) renderNear();
  });

  $("near-close").addEventListener("click", function () { nearEl.hidden = true; stopPicking(); });
  nearClear.addEventListener("click", clearNear);

  nearRadius.addEventListener("change", function () {
    if (!near) return;
    near.radius = Number(nearRadius.value) || 1000;
    fitNearArea();
    applyFilter(false);
    renderNear();
  });

  $("near-locate").addEventListener("click", function () {
    stopPicking();
    showNearError("");
    if (!("geolocation" in navigator)) {
      showNearError("This browser cannot find your location. Use Pick a spot on the map instead.");
      return;
    }
    nearSummary.textContent = "Finding your location...";
    navigator.geolocation.getCurrentPosition(
      function (position) { setNear(position.coords.latitude, position.coords.longitude); },
      function (error) {
        renderNear();
        showNearError(
          error && error.code === 1
            ? "Location is blocked for this site. Allow it in your browser settings, or pick a spot on the map."
            : "Your location could not be found. Try again, or pick a spot on the map."
        );
      },
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 }
    );
  });

  // Typed address: asked of our server only when the person presses Search (never while typing).
  var addressBusy = false;
  $("near-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var text = $("near-address").value.replace(/\s+/g, " ").trim();
    var results = $("near-results");
    results.textContent = "";
    showNearError("");
    if (text.length < 3) { showNearError("Type at least 3 letters of an address."); return; }
    if (addressBusy || !system) return;
    addressBusy = true;
    $("near-search").disabled = true;
    fetch("/api/geocode?" + systemQuery() + "&q=" + encodeURIComponent(text), { cache: "no-store" })
      .then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (body) { return { ok: response.ok, body: body }; });
      })
      .then(function (r) {
        if (!r.ok) { showNearError(r.body.error || "The address search is not available right now."); return; }
        if (!r.body.places.length) { showNearError("No match near " + (system.name || "this system") + ". Try adding the street name or city."); return; }
        r.body.places.forEach(function (place) {
          var item = el("li");
          var pick = el("button", "bus-row", place.name);
          pick.type = "button";
          pick.addEventListener("click", function () {
            results.textContent = "";
            stopPicking();
            setNear(place.lat, place.lon);
          });
          item.appendChild(pick);
          results.appendChild(item);
        });
      })
      .catch(function () { showNearError("The address search is not available right now."); })
      .then(function () { addressBusy = false; $("near-search").disabled = false; });
  });

  $("near-pick").addEventListener("click", function () {
    if (picking) { stopPicking(); return; }
    picking = true;
    showNearError("");
    $("map").classList.add("picking");
    $("near-pick").textContent = "Cancel picking";
    nearSummary.textContent = "Tap the map where you are.";
    nearEl.hidden = false;
    map.onTap = function (lat, lon) { stopPicking(); setNear(lat, lon); };
  });


  // ---------------------------------------------------------------- directions

  var tripEl = $("trip");
  var tripField = { from: $("trip-from"), to: $("trip-to") };

  function shortName(name) {
    var parts = String(name || "").split(",");
    return parts.slice(0, 2).join(",").trim().slice(0, 60);
  }

  function tripMessage(text, isError) {
    var m = $("trip-message");
    m.textContent = text || "";
    m.hidden = !text;
    m.className = isError ? "error" : "fine";
  }

  function clearTripDrawing() {
    tripState.handles.forEach(function (h) { h.remove(); });
    tripState.handles = [];
  }

  function drawPins() {
    tripState.pins.forEach(function (h) { h.remove(); });
    tripState.pins = [];
    if (!map) return;
    ["from", "to"].forEach(function (which) {
      var p = tripState[which];
      if (!p) return;
      var pin = el("div", "trip-pin " + which, which === "from" ? "A" : "B");
      tripState.pins.push(map.addMarker(pin, p.lat, p.lon));
    });
  }

  function stopTripPicking() {
    tripState.picking = null;
    if (map) map.onTap = null;
    $("map").classList.remove("picking");
    $("trip-from-map").textContent = "On map";
    $("trip-to-map").textContent = "On map";
  }

  function closeTrip() {
    if (tripEl.hidden && !tripState.handles.length && !tripState.pins.length) return;
    tripEl.hidden = true;
    stopTripPicking();
    clearTimeout(tripState.retry);
    clearTripDrawing();
    tripState.pins.forEach(function (h) { h.remove(); });
    tripState.pins = [];
  }

  function resetTrip() {
    closeTrip();
    tripState.from = tripState.to = null;
    tripState.journeys = [];
    tripField.from.value = tripField.to.value = "";
    $("trip-list").textContent = "";
    $("trip-steps").textContent = "";
    $("trip-from-results").textContent = "";
    $("trip-to-results").textContent = "";
    tripMessage("");
  }

  function setTripPoint(which, point) {
    tripState[which] = point;
    tripField[which].value = shortName(point.name);
    $("trip-" + which + "-results").textContent = "";
    drawPins();
  }

  ["from", "to"].forEach(function (which) {
    tripField[which].addEventListener("input", function () {
      tripState[which] = null;
      $("trip-" + which + "-results").textContent = "";
    });
  });

  function geocodeText(text) {
    return fetch("/api/geocode?" + systemQuery() + "&q=" + encodeURIComponent(text), { cache: "no-store" })
      .then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (body) {
          if (!response.ok) throw new Error(body.error || "The address search is not available right now.");
          return body.places || [];
        });
      });
  }

  // Looks up a typed place, uses the best match, and lists the other matches in case it is wrong.
  function resolveField(which) {
    if (tripState[which]) return Promise.resolve(true);
    var text = tripField[which].value.replace(/\s+/g, " ").trim();
    if (text.length < 3) {
      tripMessage((which === "from" ? "Where are you starting from?" : "Where do you want to go?") + " Type at least 3 letters.", true);
      return Promise.resolve(false);
    }
    return geocodeText(text).then(function (places) {
      if (!places.length) {
        tripMessage("No place found for “" + text + "” near " + (system ? system.name : "here") + ". Try adding the street or city.", true);
        return false;
      }
      setTripPoint(which, places[0]);
      var list = $("trip-" + which + "-results");
      places.slice(1, 5).forEach(function (place) {
        var item = el("li");
        var pick = el("button", "bus-row", "Not this one? " + shortName(place.name));
        pick.type = "button";
        pick.addEventListener("click", function () { setTripPoint(which, place); planTrip(0); });
        item.appendChild(pick);
        list.appendChild(item);
      });
      return true;
    });
  }

  var tripBusy = false;
  $("trip-form").addEventListener("submit", function (e) {
    e.preventDefault();
    if (tripBusy || !system) return;
    if ($("trip-mode").value !== "now" && (!$("trip-date").value || !$("trip-time").value)) { tripMessage("Choose a day and time.", true); return; }
    tripBusy = true;
    $("trip-go").disabled = true;
    tripMessage("Looking up your places...");
    resolveField("from")
      .then(function (ok) { return ok ? resolveField("to") : false; })
      .then(function (ok) { if (ok) planTrip(0); else $("trip-list").textContent = ""; })
      .catch(function (err) { tripMessage(err.message || "The address search is not available right now.", true); })
      .then(function () { tripBusy = false; $("trip-go").disabled = false; });
  });

  $("trip-swap").addEventListener("click", function () {
    var a = tripState.from, b = tripState.to, av = tripField.from.value, bv = tripField.to.value;
    tripState.from = b; tripState.to = a;
    tripField.from.value = bv; tripField.to.value = av;
    drawPins();
  });

  $("trip-here").addEventListener("click", function () {
    if (!("geolocation" in navigator)) { tripMessage("This browser cannot find your location. Type an address or use On map.", true); return; }
    tripMessage("Finding your location...");
    navigator.geolocation.getCurrentPosition(
      function (pos) {
        setTripPoint("from", { name: "My location", lat: pos.coords.latitude, lon: pos.coords.longitude });
        tripMessage("");
      },
      function (error) {
        tripMessage(error && error.code === 1 ? "Location is blocked for this site. Allow it in your browser settings, or use On map." : "Your location could not be found. Type an address or use On map.", true);
      },
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 }
    );
  });

  function startTripPicking(which) {
    if (tripState.picking === which) { stopTripPicking(); tripMessage(""); return; }
    stopTripPicking();
    tripState.picking = which;
    $("map").classList.add("picking");
    $("trip-" + which + "-map").textContent = "Cancel";
    tripMessage("Tap the map to set " + (which === "from" ? "where you are." : "where you are going."));
    map.onTap = function (lat, lon) {
      stopTripPicking();
      setTripPoint(which, { name: "Spot on the map", lat: lat, lon: lon });
      tripMessage("");
    };
  }
  $("trip-from-map").addEventListener("click", function () { startTripPicking("from"); });
  $("trip-to-map").addEventListener("click", function () { startTripPicking("to"); });

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  function localDateText(d) { return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()); }

  // Shows or hides the day and time boxes, filling in sensible values the first time.
  function syncWhen() {
    var mode = $("trip-mode").value;
    $("trip-date").hidden = $("trip-time").hidden = mode === "now";
    if (mode === "now") return;
    var soon = new Date(Date.now() + (mode === "arrive" ? 60 : 15) * 60000);
    soon.setMinutes(Math.ceil(soon.getMinutes() / 5) * 5, 0, 0);
    var last = new Date(Date.now() + 14 * 86400000);
    $("trip-date").min = localDateText(new Date());
    $("trip-date").max = localDateText(last);
    if (!$("trip-date").value) $("trip-date").value = localDateText(soon);
    if (!$("trip-time").value) $("trip-time").value = pad2(soon.getHours()) + ":" + pad2(soon.getMinutes());
  }
  $("trip-mode").addEventListener("change", syncWhen);

  function whenQuery() {
    var mode = $("trip-mode").value;
    if (mode === "now") return "";
    return "&mode=" + mode + "&date=" + encodeURIComponent($("trip-date").value) + "&time=" + encodeURIComponent($("trip-time").value);
  }

  function planTrip(attempt) {
    clearTimeout(tripState.retry);
    if (!system || !tripState.from || !tripState.to) return;
    var q = systemQuery() + "&flat=" + tripState.from.lat + "&flon=" + tripState.from.lon + "&tlat=" + tripState.to.lat + "&tlon=" + tripState.to.lon + whenQuery();
    tripMessage(attempt ? "Loading " + system.name + "'s schedule. This takes a moment the first time..." : "Finding trips...");
    fetch("/api/plan?" + q, { cache: "no-store" })
      .then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (body) { return { ok: response.ok, body: body }; });
      })
      .then(function (r) {
        var body = r.body;
        if (!r.ok) { tripMessage(body.error || "Trips could not be planned right now.", true); return; }
        if (body.state === "loading") {
          if (attempt >= 24) { tripMessage("The schedule is still loading. Please try again in a minute.", true); return; }
          tripState.retry = setTimeout(function () { planTrip(attempt + 1); }, 5000);
          tripMessage("Loading " + system.name + "'s schedule. This takes a moment the first time...");
          return;
        }
        if (body.state === "off") { tripMessage("Trip planning is not available for " + system.name + " yet.", true); return; }
        if (body.state === "failed") { tripMessage("The schedule could not be loaded, so trips cannot be planned right now." + (body.detail ? " (" + body.detail + ")" : ""), true); return; }
        if (body.state === "outside") { tripMessage(body.note || "That place is too far away.", true); return; }
        if (body.state === "past") { tripMessage(body.note || "That time has already passed.", true); $("trip-list").textContent = ""; $("trip-steps").textContent = ""; clearTripDrawing(); return; }
        tripState.journeys = body.journeys || [];
        tripState.now = body.now || Math.round(Date.now() / 1000);
        tripState.selected = 0;
        if (!tripState.journeys.length) {
          tripMessage(body.mode === "arrive"
            ? "No bus trip gets you there by then. Try a later time."
            : $("trip-mode").value === "now"
              ? "No bus trip found from there to there right now. The stops may be too far to walk to, or buses may have stopped for the night."
              : "No bus trip found from there to there at that time. The stops may be too far to walk to, or buses may not run then.", true);
          $("trip-list").textContent = "";
          $("trip-steps").textContent = "";
          clearTripDrawing();
          return;
        }
        tripMessage("");
        if (body.target && body.mode) {
          var target = new Date(body.target * 1000);
          tripMessage((body.mode === "arrive" ? "Arriving by " : "Leaving after ") +
            target.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }));
        }
        renderTripList();
        selectJourney(0);
      })
      .catch(function () { tripMessage("Trips could not be planned right now.", true); });
  }

  function busColor(index) { return PALETTE[index % PALETTE.length]; }

  function busLegs(journey) { return journey.legs.filter(function (l) { return l.type === "bus"; }); }

  function renderTripList() {
    var list = $("trip-list");
    list.textContent = "";
    tripState.journeys.forEach(function (j, i) {
      var item = el("li");
      var card = el("button", "trip-card");
      card.type = "button";
      card.setAttribute("aria-pressed", i === tripState.selected ? "true" : "false");
      var title = j.legs.length === 1 ? "Walk " + j.minutes + " min" : j.departsText + " → " + j.arrivesText;
      card.appendChild(el("strong", "", title));
      var detail = j.legs.length === 1 ? "No bus needed." : j.minutes + " min · " + (j.transfers ? j.transfers + (j.transfers === 1 ? " transfer" : " transfers") : "no transfer") +
        " · " + j.walkMinutes + " min walking" + (j.waitMinutes >= 1 ? " · " + j.waitMinutes + " min waiting" : "");
      card.appendChild(el("span", "fine", detail));
      var chips = el("div", "trip-chips");
      var bi = 0;
      j.legs.forEach(function (l) {
        if (l.type === "walk") { if (l.minutes >= 2) chips.appendChild(el("span", "chip walk", "Walk " + l.minutes)); return; }
        var chip = el("span", "chip", l.route);
        chip.style.background = busColor(bi++);
        chips.appendChild(chip);
      });
      card.appendChild(chips);
      card.addEventListener("click", function () { selectJourney(i); });
      item.appendChild(card);
      list.appendChild(item);
    });
  }

  function minutesAway(epoch) { return Math.max(0, Math.round((epoch - tripState.now) / 60)); }

  function renderSteps(journey) {
    var steps = $("trip-steps");
    steps.textContent = "";
    var bi = 0;
    journey.legs.forEach(function (l, idx) {
      var item = el("li");
      if (l.type === "walk") {
        var target = idx === journey.legs.length - 1 ? "your destination" : (l.to.name || "the stop");
        item.appendChild(el("span", "", "Walk " + l.minutes + " min to " + target + "."));
        item.style.borderLeftColor = "#8a8f98";
      } else {
        var before = idx > 0 ? journey.legs[idx - 1] : null;
        var gap = before ? Math.round((l.departs - before.arrives) / 60) : 0;
        if (gap >= 2) {
          var waitItem = el("li", "wait-step");
          waitItem.appendChild(el("span", "", "Wait " + gap + " min at " + (l.from.name || "the stop") + "."));
          steps.appendChild(waitItem);
        }
        var color = busColor(bi++);
        item.style.borderLeftColor = color;
        var head = el("strong", "", "Take " + l.route + (l.routeName ? " " + l.routeName : "") + (l.headsign ? " toward " + l.headsign : ""));
        item.appendChild(head);
        var board = el("div");
        board.appendChild(document.createTextNode("Board at " + l.from.name + " at "));
        board.appendChild(el("span", "when", l.departsText));
        if (typeof l.delayMinutes === "number" && l.delayMinutes >= 1) {
          board.appendChild(el("span", "late", " (running " + l.delayMinutes + " min late; scheduled " + (l.scheduledDepartsText || "earlier") + ")"));
        }
        if (bi === 1 || idx === 1) {
          var away = minutesAway(l.departs);
          if (away <= 180) board.appendChild(document.createTextNode(away === 0 ? ", leaving now." : ", in " + away + " min."));
        }
        item.appendChild(board);
        item.appendChild(el("div", "", "Get off at " + l.to.name + " at " + l.arrivesText + " (" + l.stopCount + (l.stopCount === 1 ? " stop)." : " stops).")));
      }
      steps.appendChild(item);
    });
    var last = journey.legs[journey.legs.length - 1];
    steps.appendChild(el("li", "", "Arrive about " + last.arrivesText + "."));
  }

  function selectJourney(i) {
    tripState.selected = i;
    var journey = tripState.journeys[i];
    if (!journey || !map) return;
    Array.prototype.forEach.call($("trip-list").querySelectorAll(".trip-card"), function (c, n) {
      c.setAttribute("aria-pressed", n === i ? "true" : "false");
    });
    renderSteps(journey);
    clearTripDrawing();
    var south = 90, west = 180, north = -90, east = -180;
    var bi = 0;
    journey.legs.forEach(function (l) {
      var color = l.type === "bus" ? busColor(bi++) : "#555b66";
      tripState.handles.push(map.addLine(l.path, color, l.type === "walk"));
      l.path.forEach(function (pt) {
        south = Math.min(south, pt[0]); north = Math.max(north, pt[0]);
        west = Math.min(west, pt[1]); east = Math.max(east, pt[1]);
      });
      if (l.type === "bus") {
        [l.from, l.to].forEach(function (end) {
          var dot = el("div", "trip-dot");
          dot.style.background = color;
          tripState.handles.push(map.addMarker(dot, end.lat, end.lon));
        });
      }
    });
    var padLat = (north - south) * 0.15 + 0.002, padLon = (east - west) * 0.15 + 0.002;
    var covered = 0;
    var mapBox = $("map").getBoundingClientRect(), sheetBox = tripEl.getBoundingClientRect();
    if (!tripEl.hidden && sheetBox.width > mapBox.width * 0.8) covered = Math.max(0, mapBox.bottom - sheetBox.top);
    map.fitBounds(south - padLat, west - padLon, north + padLat, east + padLon, covered);
  }

  // The search box at the top: click it (or type a place and press Enter) to get directions.
  var dirGo = $("dir-go");
  function openTrip(text) {
    var wasOpen = !tripEl.hidden;
    if (!wasOpen) openTripPanel();
    var typed = (text || "").replace(/\s+/g, " ").trim();
    if (!typed) { if (!wasOpen) tripField.to.focus(); return; }
    tripField.to.value = typed;
    tripState.to = null;
    drawPins();
    dirGo.value = "";
    dirGo.blur();
    if (tripState.from) { $("trip-form").requestSubmit(); return; }
    tripMessage("Where are you starting from? Type it, or tap My location.");
    tripField.from.focus();
  }
  dirGo.addEventListener("click", function () { if (tripEl.hidden) openTrip(""); });
  dirGo.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); openTrip(dirGo.value); }
  });

  // The Routes button opens the box for choosing which routes or buses to show.
  var routesPop = $("routes-pop");
  var routesOpen = $("routes-open");
  function setRoutesOpen(open) {
    routesPop.hidden = !open;
    routesOpen.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) searchEl.focus();
  }
  routesOpen.addEventListener("click", function () { setRoutesOpen(routesPop.hidden); });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !routesPop.hidden) { setRoutesOpen(false); routesOpen.focus(); }
  });
  document.addEventListener("click", function (e) {
    if (!routesPop.hidden && !routesPop.contains(e.target) && e.target !== routesOpen) setRoutesOpen(false);
  });

  function openTripPanel() {
    infoEl.hidden = true;
    shareEl.hidden = true;
    nearEl.hidden = true;
    alertsEl.hidden = true;
    closeTrip();
    favsEl.hidden = true;
    clearArrivals();
    tripEl.hidden = false;
    drawPins();
    if (tripState.journeys.length) selectJourney(tripState.selected);
  }
  $("trip-close").addEventListener("click", closeTrip);

  // ---------------------------------------------------------------- route lines

  function removeLine(route) {
    var entry = routeLines[route];
    if (!entry) return;
    clearTimeout(entry.retry);
    entry.handles.forEach(function (h) { h.remove(); });
    delete routeLines[route];
  }

  function drawLines(route, color, lines) {
    var entry = routeLines[route];
    if (!entry) return;
    lines.forEach(function (points) { entry.handles.push(map.addLine(points, color)); });
  }

  function loadLine(route, color) {
    if (!map || !system) return;
    var entry = routeLines[route] = routeLines[route] || { handles: [], retry: null, system: system.id };
    var key = system.id + "|" + route;
    if (lineCache[key]) { drawLines(route, color, lineCache[key]); return; }
    fetch("/api/route-lines?" + systemQuery() + "&route=" + encodeURIComponent(route), { cache: "no-store" })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (data) {
        if (routeLines[route] !== entry) return; // no longer chosen, or the system changed
        if (!data || data.state === "loading") { entry.retry = setTimeout(function () { loadLine(route, color); }, 5000); return; }
        if (data.state !== "ready") return; // this system has no schedule file, so there are no lines
        lineCache[key] = data.lines || [];
        drawLines(route, color, lineCache[key]);
      })
      .catch(function () {
        if (routeLines[route] === entry) entry.retry = setTimeout(function () { loadLine(route, color); }, 15000);
      });
  }

  // Draw a line for each chosen route, in the route's colour, and remove the ones no longer chosen.
  function syncLines() {
    var wanted = {};
    tags.forEach(function (t) { if (t.type === "route") wanted[t.value] = t.color; });
    Object.keys(routeLines).forEach(function (route) { if (!wanted[route]) removeLine(route); });
    Object.keys(wanted).forEach(function (route) { if (!routeLines[route]) loadLine(route, wanted[route]); });
  }

  // ---------------------------------------------------------------- search and tags

  function isShown(b) {
    if (!layers.buses) return false;
    if (near && distanceM(b.lat, b.lon, near.lat, near.lon) > near.radius) return false;
    if (!tags.length) return true;
    return tags.some(function (t) {
      return t.type === "route" ? b.route === t.value : !!b.label && b.label === t.value;
    });
  }

  function hasTag(type, value) {
    return tags.some(function (t) { return t.type === type && t.value === value; });
  }

  function tagName(t) { return (t.type === "route" ? "Route " : "Bus ") + t.value; }

  function validTag(t) {
    return t && (t.type === "route" || t.type === "bus") && typeof t.value === "string" &&
      t.value.length > 0 && t.value.length <= 40;
  }

  function routeColor(route) {
    for (var i = 0; i < tags.length; i++) {
      if (tags[i].type === "route" && tags[i].value === route) return tags[i].color || "";
    }
    return "";
  }

  // The first colour no chosen route is using; once all are used, colours repeat.
  function nextColor() {
    var used = tags.filter(function (t) { return t.type === "route" && t.color; }).map(function (t) { return t.color; });
    for (var i = 0; i < PALETTE.length; i++) {
      if (used.indexOf(PALETTE[i]) < 0) return PALETTE[i];
    }
    return PALETTE[used.length % PALETTE.length];
  }

  function giveColors(list) {
    var chosen = [];
    list.forEach(function (t) {
      if (t.type !== "route") return;
      if (PALETTE.indexOf(t.color) < 0 || chosen.indexOf(t.color) >= 0) t.color = "";
      if (t.color) chosen.push(t.color);
    });
    list.forEach(function (t) {
      if (t.type !== "route" || t.color) return;
      var free = PALETTE.filter(function (c) { return chosen.indexOf(c) < 0; });
      t.color = free.length ? free[0] : PALETTE[chosen.length % PALETTE.length];
      chosen.push(t.color);
    });
    return list;
  }

  function tagsKey() { return TAGS_KEY + (system && system.id ? ":" + system.id : ""); }

  function loadTags() {
    try {
      var list = JSON.parse(localStorage.getItem(tagsKey()) || "[]");
      return Array.isArray(list) ? giveColors(list.filter(validTag).slice(0, MAX_TAGS)) : [];
    } catch (err) {
      return [];
    }
  }

  function saveTags() {
    try { localStorage.setItem(tagsKey(), JSON.stringify(tags)); } catch (err) { /* storage can be off */ }
  }

  function renderTags() {
    tagsEl.textContent = "";
    tags.forEach(function (t, index) {
      var item = el("li");
      if (t.type === "route" && t.color) {
        var swatch = el("span", "swatch");
        swatch.style.backgroundColor = t.color;
        swatch.setAttribute("aria-hidden", "true");
        item.appendChild(swatch);
      }
      item.appendChild(el("span", "", tagName(t)));
      var remove = el("button", "", "×");
      remove.type = "button";
      remove.setAttribute("aria-label", "Remove " + tagName(t));
      remove.addEventListener("click", function () { removeTag(index); });
      item.appendChild(remove);
      tagsEl.appendChild(item);
    });
    tagsRow.hidden = !tags.length;
  }

  function applyFilter(fit) {
    buses.forEach(function (b) {
      var m = markers[b.id];
      if (m) { tint(b); m.handle.setHidden(!isShown(b)); }
    });
    syncLines();
    renderAlertsBadge();
    if (layers.stops) { clearTimeout(stopTimer); refreshStops(); }
    var selected = buses.filter(function (b) { return b.id === selectedId; })[0];
    if (selected && !isShown(selected)) {
      clearSelection();
      infoEl.hidden = true;
    }
    renderTags();
    renderStatus();
    renderList();
    if (busRequest().key !== lastRequestKey) poll(); // the choice changed what needs loading
    if (fit) fitToShown();
  }

  // After choosing a bus, show where the chosen buses are.
  function fitToShown() {
    var shown = buses.filter(isShown);
    if (!tags.length || !shown.length || !map) return;
    var south = 90, north = -90, west = 180, east = -180;
    shown.forEach(function (b) {
      south = Math.min(south, b.lat); north = Math.max(north, b.lat);
      west = Math.min(west, b.lon); east = Math.max(east, b.lon);
    });
    map.fitBounds(south, west, north, east);
  }

  function addTag(tag) {
    if (hasTag(tag.type, tag.value) || tags.length >= MAX_TAGS) return;
    tags.push(tag.type === "route" ? { type: tag.type, value: tag.value, color: nextColor() } : { type: tag.type, value: tag.value });
    saveTags();
    searchEl.value = "";
    closeSuggestions();
    fitPending = true; // fit again once the chosen routes' buses have loaded
    applyFilter(true);
  }

  function removeTag(index) {
    tags.splice(index, 1);
    saveTags();
    applyFilter(false);
    searchEl.focus();
  }

  var options = [];
  var active = -1;

  function countText(n) { return n === 1 ? "1 bus" : n + " buses"; }

  function findOptions(raw) {
    var q = raw.trim().toLowerCase();
    var found = [];
    routes.forEach(function (r) {
      if (hasTag("route", r)) return;
      var name = routeNames[r] || "";
      var byCode = r.toLowerCase().indexOf(q);
      var byName = name.toLowerCase().indexOf(q);
      if (q && byCode < 0 && byName < 0) return;
      var n = routeCounts[r] !== undefined ? routeCounts[r] : buses.filter(function (b) { return b.route === r; }).length;
      found.push({
        type: "route",
        value: r,
        note: (name ? name + ", " : "") + countText(n),
        rank: byCode === 0 ? 0 : byCode > 0 ? 1 : 2,
      });
    });
    if (q) {
      buses.forEach(function (b) {
        if (!b.label || b.label === b.route || hasTag("bus", b.label)) return;
        if (b.label.toLowerCase().indexOf(q) < 0) return;
        if (found.some(function (f) { return f.type === "bus" && f.value === b.label; })) return;
        found.push({ type: "bus", value: b.label, note: b.route ? "route " + b.route : "", rank: 3 });
      });
    }
    found.sort(function (a, b) { return a.rank - b.rank; });
    return found.slice(0, 8);
  }

  function setActive(index) {
    active = index;
    Array.prototype.forEach.call(suggestEl.children, function (li, i) {
      li.setAttribute("aria-selected", i === index ? "true" : "false");
    });
    if (index >= 0 && suggestEl.children[index]) {
      searchEl.setAttribute("aria-activedescendant", suggestEl.children[index].id);
      suggestEl.children[index].scrollIntoView({ block: "nearest" });
    } else {
      searchEl.removeAttribute("aria-activedescendant");
    }
  }

  function closeSuggestions() {
    suggestEl.hidden = true;
    suggestEl.textContent = "";
    options = [];
    searchEl.setAttribute("aria-expanded", "false");
    setActive(-1);
  }

  function openSuggestions() {
    options = findOptions(searchEl.value);
    suggestEl.textContent = "";
    if (!options.length) {
      if (!searchEl.value.trim()) { closeSuggestions(); return; }
      suggestEl.appendChild(el("li", "none", "No route or bus matches that."));
    }
    options.forEach(function (o, i) {
      var li = el("li");
      li.id = "bus-option-" + i;
      li.setAttribute("role", "option");
      li.appendChild(document.createTextNode(tagName(o)));
      if (o.note) {
        li.appendChild(document.createTextNode(" "));
        li.appendChild(el("small", "", o.note));
      }
      li.addEventListener("mousedown", function (e) { e.preventDefault(); addTag(o); });
      suggestEl.appendChild(li);
    });
    suggestEl.hidden = false;
    searchEl.setAttribute("aria-expanded", "true");
    setActive(options.length ? 0 : -1);
  }

  searchEl.addEventListener("input", openSuggestions);
  searchEl.addEventListener("focus", openSuggestions);
  searchEl.addEventListener("blur", closeSuggestions);
  searchEl.addEventListener("keydown", function (e) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (suggestEl.hidden) openSuggestions();
      if (!options.length) return;
      e.preventDefault();
      var step = e.key === "ArrowDown" ? 1 : -1;
      setActive((active + step + options.length) % options.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (options[active]) addTag(options[active]);
    } else if (e.key === "Escape") {
      if (!suggestEl.hidden) closeSuggestions(); else searchEl.value = "";
    } else if (e.key === "Backspace" && !searchEl.value && tags.length) {
      removeTag(tags.length - 1);
    }
  });

  $("tags-clear").addEventListener("click", function () {
    tags = [];
    saveTags();
    applyFilter(false);
    searchEl.focus();
  });

  $("info-close").addEventListener("click", function () {
    infoEl.hidden = true;
    clearArrivals();
    clearSelection();
  });

  // ---------------------------------------------------------------- sharing a ride

  var share = { session: null, watch: null, sent: 0, lastSent: 0, route: "", centered: false, wake: null };

  function showShareError(text) {
    shareError.textContent = text || "";
    shareError.hidden = !text;
  }

  function post(url, body, keepalive) {
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive: !!keepalive,
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        return { ok: response.ok, status: response.status, data: data };
      });
    });
  }

  function renderShare() {
    var sharing = !!share.session;
    shareSetup.hidden = sharing;
    shareLive.hidden = !sharing;
    shareOpen.textContent = sharing ? "Sharing route " + share.route : "Share my bus";
    shareOpen.classList.toggle("live", sharing);
    if (sharing) {
      shareStatus.textContent = share.sent
        ? "Sharing route " + share.route + ". " + share.sent + " position" + (share.sent === 1 ? "" : "s") + " sent."
        : "Sharing route " + share.route + ". Waiting for your phone's location.";
    }
  }

  function releaseWake() {
    if (share.wake && share.wake.release) { share.wake.release().catch(function () {}); }
    share.wake = null;
  }

  function keepScreenOn() {
    if (!("wakeLock" in navigator)) return;
    navigator.wakeLock.request("screen").then(function (lock) { share.wake = lock; }).catch(function () {});
  }

  function stopSharing(message) {
    if (share.watch !== null) navigator.geolocation.clearWatch(share.watch);
    if (share.session) post("/api/riders/stop", { session: share.session }, true).catch(function () {});
    share = { session: null, watch: null, sent: 0, lastSent: 0, route: "", centered: false, wake: share.wake };
    releaseWake();
    renderShare();
    showShareError(message || "");
  }

  function onPosition(position) {
    if (!share.session) return;
    var now = Date.now();
    if (now - share.lastSent < 5000) return;
    share.lastSent = now;
    var c = position.coords;
    if (!share.centered) { share.centered = true; map.setView(c.latitude, c.longitude); }
    post("/api/riders/report", {
      session: share.session,
      lat: c.latitude,
      lon: c.longitude,
      accuracy: c.accuracy,
    }).then(function (result) {
      if (!share.session) return;
      if (result.ok) {
        if (result.data.result === "ok") share.sent += 1;
        showShareError(result.data.result === "ignored" ? "Waiting for a stronger location signal." : "");
        renderShare();
      } else if (result.status === 404) {
        stopSharing(result.data.error || "Sharing has ended.");
      } else if (result.status !== 429) {
        showShareError(result.data.error || "Your position could not be sent.");
      }
    }).catch(function () { showShareError("Could not reach the server. Still trying."); });
  }

  function onPositionError(error) {
    if (error && error.code === 1) {
      stopSharing("Location is blocked for this site. Allow it in your browser settings, then try again.");
    } else {
      showShareError("Your phone could not find its location. Still trying.");
    }
  }

  routePick.addEventListener("change", function () {
    routePick.dataset.touched = "yes";
    routeOther.hidden = routePick.value !== "__other";
  });

  $("share-start").addEventListener("click", function () {
    showShareError("");
    var route = routePick.value === "__other" ? routeOther.value.trim() : routePick.value;
    if (!route) { showShareError("Choose or type the route you are on."); return; }
    if (!("geolocation" in navigator)) {
      showShareError("This browser cannot share location. Try again on your phone's own browser.");
      return;
    }
    var body = { route: route };
    if (system && system.id) body.system = system.id;
    post("/api/riders/start", body).then(function (result) {
      if (!result.ok) { showShareError(result.data.error || "Could not start sharing."); return; }
      share.session = result.data.session;
      share.route = route;
      share.watch = navigator.geolocation.watchPosition(onPosition, onPositionError, {
        enableHighAccuracy: true,
        maximumAge: 5000,
        timeout: 30000,
      });
      keepScreenOn();
      renderShare();
    }).catch(function () { showShareError("Could not reach the server. Try again."); });
  });

  $("share-stop").addEventListener("click", function () { stopSharing(""); shareEl.hidden = true; });
  $("share-cancel").addEventListener("click", function () { shareEl.hidden = true; showShareError(""); });

  shareOpen.addEventListener("click", function () {
    infoEl.hidden = true;
    nearEl.hidden = true;
    alertsEl.hidden = true;
    closeTrip();
    clearArrivals();
    shareEl.hidden = !shareEl.hidden;
    renderShare();
  });

  window.addEventListener("pagehide", function () {
    if (share.session) post("/api/riders/stop", { session: share.session }, true).catch(function () {});
  });

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") {
      poll();
      if (share.session && !share.wake) keepScreenOn();
    }
  });

  // ---------------------------------------------------------------- start

  layers = loadLayers();
  renderLayers();
  setUpRadius();
  renderTags();

  function loadSystems() {
    return fetch("/api/systems", { cache: "no-store" })
      .then(function (response) { return response.ok ? response.json() : null; })
      .catch(function () { return null; });
  }

  fetch("/api/config", { cache: "no-store" })
    .then(function (response) { return response.json(); })
    .then(function (data) {
      config = data;
      map = new window.SimpleMap($("map"), {
        center: data.center,
        zoom: data.zoom,
        tileUrl: data.tileUrl,
        attribution: data.attribution,
      });
      map.onChange = function () { scheduleStops(); scheduleBuses(); };
      renderRoutes();
      setInterval(function () { if (document.visibilityState === "visible") loadAlerts(); }, 60000);
      setInterval(function () {
        if (document.visibilityState === "visible") poll();
      }, Math.max(5, data.refreshSeconds) * 1000);
      return loadSystems().then(function (result) {
        systems = result && result.systems ? result.systems : [];
        if (systems.length > 1) {
          var saved = systemById(savedSystem());
          if (saved && saved.available) chooseSystem(saved, false);
          else showPicker();
        } else {
          chooseSystem(systems[0] || { id: "", name: data.agency, center: data.center, zoom: data.zoom }, false);
        }
      });
    })
    .catch(function () { statusEl.textContent = "Could not load the map. Check your connection and reload."; });
})();
