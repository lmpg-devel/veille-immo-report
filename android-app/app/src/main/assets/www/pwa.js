(function () {
  "use strict";

  const APP_VERSION = "pwa-2026-12-18-01";
  const DAILY_REFRESH_URL = "https://veille-immo-actualisation.lmpg110312.chatgpt.site";
  let dailyRefreshPromise = null;
  let dailyRefreshState = "checking";
  let dailyStatusReceivedAt = 0;
  let dailyWork = null;
  let nextProgressApiRead = 0;
  const progressUnits = new Map([
    ["Immoweb", "communes traitées"], ["Immovlan", "communes traitées"], ["2ememain", "communes traitées"],
    ["Agences", "sites traités"], ["OSM", "répertoire d’agences traité"], ["Zimmo", "source traitée"],
    ["Validation", "contrôle terminé"]
  ]);

  /** Read the latest collector measurement for this run. Preserve its timestamp across network interruptions. */
  async function readDailyWork(runId) {
    if (!Number.isSafeInteger(runId) || runId <= 0) { dailyWork = null; return; }
    if (dailyWork?.runId !== String(runId)) dailyWork = null;
    try {
      const now = Date.now();
      const direct = now >= nextProgressApiRead;
      if (direct) nextProgressApiRead = now + 75000;
      const url = direct
        ? "https://api.github.com/repos/lmpg-devel/veille-immo-report/contents/progress.json?ref=veille-immo-progress"
        : "https://raw.githubusercontent.com/lmpg-devel/veille-immo-report/veille-immo-progress/progress.json?t=" + Math.floor(now / 15000);
      const response = await fetch(url, {cache:"no-store", headers:direct ? {Accept:"application/vnd.github.raw+json"} : {}, signal:AbortSignal.timeout(4500)});
      if (!response.ok) return;
      const sample = await response.json();
      if (sample.runId !== String(runId) || !["maison","terrain"].includes(sample.property)
          || !progressUnits.has(sample.source) || !Number.isSafeInteger(sample.done) || !Number.isSafeInteger(sample.total)
          || sample.total < 0 || sample.done < 0 || sample.done > sample.total || !Number.isFinite(Date.parse(sample.updatedAt))) return;
      if (!dailyWork || Date.parse(sample.updatedAt) >= Date.parse(dailyWork.updatedAt)) dailyWork = sample;
    } catch (error) {
      console.debug("Mesure de collecte indisponible", error.name);
    }
  }
  let dailyCheckedDay = "";
  const CONFIG_URL = "config/veille-immo.json";
  const LOCATION_BOUNDARIES_URL = "data/location-boundaries.geojson";
  const LOCATION_DISTANCES_URL = "data/location-distances.json";
  const TRANSIT_ROUTES_URL = "data/transit-routes.json";
  const OVERPASS_ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.osm.ch/api/interpreter"
  ];
  const TRANSIT_TILE_URL = "https://tile.memomaps.de/tilegen/{z}/{x}/{y}.png";
  const TRANSIT_TILE_ATTRIBUTION = "Transport: &copy; OpenStreetMap contributors, OPNVKarte";
  const STORAGE_KEY = "veille-immo-seen-ids";
  const INIT_KEY = "veille-immo-initialized";
  const PRICE_FILTER_KEY = "veille-immo-price-max";
  const PRICE_FILTER_CONFIG_KEY = "veille-immo-price-config-max";
  const SHOW_OPTION_KEY = "veille-immo-show-option";
  const LOCATION_FILTER_KEY = "veille-immo-selected-locations";
  const LOCATION_DISTANCE_KEY = "veille-immo-location-distance-km";
  const FAVORITES_KEY = "veille-immo-favorites";
  const NEW_ONLY_KEY = "veille-immo-new-only";
  const LAST_LAUNCH_KEY = "veille-immo-last-launch-ids";
  const OPENING_BASELINE_KEY = "veille-immo-opening-baseline";
  const NEW_LISTING_MAX_AGE_MS = 72 * 60 * 60 * 1000;
  const DEFAULT_MAX_PRICE = 350000;
  const SEARCH_MODE_KEY = "veille-immo-search-mode";
  const DEFAULT_SEARCH_MODE = "house";
  const SEARCH_MODES = {
    house: {
      key: "house",
      propertyType: "maison",
      label: "Maisons",
      labelSingular: "maison",
      resultsFile: "results.json",
      maxPrice: 350000
    },
    land: {
      key: "land",
      propertyType: "terrain",
      label: "Terrains à bâtir",
      labelSingular: "terrain à bâtir",
      resultsFile: "results-terrain.json",
      maxPrice: 100000
    }
  };
  const DEFAULT_LOCATION_DISTANCE_KM = 15;
  const MAX_LOCATION_DISTANCE_KM = 15;
  let deferredInstallPrompt = null;
  let latestPayload = null;
  let latestConfig = null;
  let currentPriceMax = null;
  let currentPriceConfigMax = null;
  let showOptionListings = false;
  let selectedLocationKeys = null;
  let currentLocationDistanceKm = null;
  let latestLocationBoundaries = null;
  let latestLocationDistances = null;
  let latestTransitRoutes = null;
  const transitStops = new Map();
  const nearbyRoutes = new Map();
  let locationBoundaryLayer = null;
  let locationBoundariesByKey = {};
  let routePreviewLayer = null;
  let routePreviewStatusControl = null;
  let routePreviewStatusElement = null;
  let routePreviewEntries = {};
  let transitTileLayer = null;
  let renderedMapMarkers = [];
  let favoriteListingIds = new Set();
  let newListingIds = new Set();
  let newListingDetails = {};
  let newListingPreviousSource = "none";
  let newListingPreviousCount = 0;
  let openingBaselineCache = null;
  let showNewListingsOnly = false;
  let pendingMapEnhancementTimer = null;
  let pendingMapEnhancementAttempts = 0;
  let currentSearchMode = storedSearchMode();
  const ROUTE_REFERENCES = [
    { key: "bourse", label: "Bourse de Bruxelles", lat: 50.8478282, lon: 4.3491201 },
    { key: "decoster", label: "110 rue Pierre Decoster, Forest", lat: 50.8230517, lon: 4.3297564 }
  ];

  function storedSearchMode() {
    try {
      const stored = localStorage.getItem(SEARCH_MODE_KEY);
      return SEARCH_MODES[stored] ? stored : DEFAULT_SEARCH_MODE;
    } catch (error) {
      return DEFAULT_SEARCH_MODE;
    }
  }

  function activeSearchProfile() {
    return SEARCH_MODES[currentSearchMode] || SEARCH_MODES[DEFAULT_SEARCH_MODE];
  }

  function modeStorageKey(baseKey) {
    return baseKey + "-" + activeSearchProfile().key;
  }

  function configuredSearchMode(config, mode) {
    const key = mode || currentSearchMode;
    const fallback = SEARCH_MODES[key] || SEARCH_MODES[DEFAULT_SEARCH_MODE];
    const configured = config && config.searchModes && config.searchModes[key] ? config.searchModes[key] : {};
    return Object.assign({}, fallback, configured);
  }
  function isStandalone() {
    return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  }

  function injectControls() {
    if (document.getElementById("pwaControls")) {
      return;
    }

    const style = document.createElement("style");
    style.textContent = [
      ".pwa-controls{position:fixed;right:14px;bottom:14px;z-index:10001;display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}",
      ".pwa-controls button{border:1px solid #c8d1d8;background:#fff;color:#17202a;border-radius:6px;padding:9px 11px;font:600 13px Arial,sans-serif;box-shadow:0 6px 18px rgba(0,0,0,.14)}",
      ".pwa-controls button.primary{background:#0b5c86;border-color:#0b5c86;color:#fff}",
      ".pwa-status{position:fixed;left:14px;bottom:62px;z-index:10001;max-width:420px;background:#17202a;color:#fff;border-radius:8px;padding:10px 12px;font:13px Arial,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.25)}",
      ".search-mode-switch{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:12px 0 14px;padding:7px;background:#e8eef2;border:1px solid #cbd5dc;border-radius:10px;width:max-content;max-width:100%;box-sizing:border-box}",
      ".search-mode-switch-label{font:700 13px Arial,sans-serif;color:#33424d;padding:0 5px}",
      ".search-mode-buttons{display:inline-flex;gap:4px;flex-wrap:wrap}",
      ".search-mode-button{border:1px solid transparent;background:transparent;color:#253540;border-radius:7px;padding:9px 14px;font:700 14px Arial,sans-serif;cursor:pointer}",
      ".search-mode-button[aria-pressed='true']{background:#0b5c86;color:#fff;box-shadow:0 2px 7px rgba(11,92,134,.24)}",
      ".search-mode-button:focus-visible{outline:3px solid rgba(11,92,134,.28);outline-offset:2px}",
      ".price-filter-panel{background:#fff;border:1px solid #d8dee3;border-radius:7px;margin:12px 0;padding:9px 12px;display:grid;grid-template-columns:auto minmax(100px,1fr) auto auto auto;gap:8px;align-items:center}",
      ".price-filter-panel>div:first-child{display:flex;align-items:center;white-space:nowrap}",
      ".price-filter-title{font-weight:700;color:#182026;display:inline}",
      ".price-filter-count{font-size:13px;color:#5c6670;margin-left:8px;display:inline}",
      ".price-filter-range{width:100%;accent-color:#0b5c86}",
      ".price-filter-inputs{display:flex;align-items:center;gap:8px;justify-content:flex-end}",
      ".price-filter-inputs input{width:105px;border:1px solid #c8d1d8;border-radius:6px;padding:8px 7px;font:600 14px Arial,sans-serif;color:#182026}",
      ".price-filter-inputs button{border:1px solid #c8d1d8;background:#fff;border-radius:6px;padding:8px 7px;font:600 13px Arial,sans-serif;color:#17202a}",
      ".price-filter-inputs button:disabled{opacity:.65;cursor:wait}",
      ".filter-toggle{display:inline-flex;align-items:center;gap:8px;font:600 13px Arial,sans-serif;color:#253540;white-space:nowrap}",
      ".filter-source-counts{font-size:10px;color:#41515d;min-width:0;overflow-wrap:anywhere}",
      ".filter-refresh-status{grid-column:1/-1;font-size:13px;color:#0b5c86;font-weight:700;min-height:18px}",
      ".filter-refresh-status:empty{display:none}",
      ".location-filter-panel{background:#fff;border:1px solid #d8dee3;border-radius:7px;margin:0 0 14px;padding:9px 12px}",
      ".location-filter-head{display:flex;align-items:center;gap:12px;flex-wrap:nowrap;margin-bottom:9px}",
      ".location-filter-title{font-weight:700;color:#182026}",
      ".location-filter-count{font-size:13px;color:#5c6670;margin-left:8px}",
      ".location-filter-actions{display:flex;gap:8px;flex-wrap:nowrap}",
      ".location-filter-actions button,.location-chip{border:1px solid #c8d1d8;background:#fff;border-radius:999px;padding:7px 10px;font:600 13px Arial,sans-serif;color:#17202a;cursor:pointer}",
      ".location-distance-filter{display:grid;grid-template-columns:auto minmax(140px,1fr) auto;gap:8px;align-items:center;margin:0;min-width:360px;flex:1}",
      ".location-distance-filter label{font:700 13px Arial,sans-serif;color:#182026}",
      ".location-distance-filter input{width:100%;accent-color:#0b5c86}",
      ".location-distance-value{font:700 13px Arial,sans-serif;color:#0b5c86;white-space:nowrap}",
      ".location-chip-list{display:flex;flex-wrap:wrap;gap:8px}",
      ".location-chip.is-active{background:#0b5c86;border-color:#0b5c86;color:#fff}",
      ".location-chip:focus-visible,.location-filter-actions button:focus-visible{outline:3px solid rgba(11,92,134,.28);outline-offset:2px}",
      ".location-boundary-path{cursor:pointer;transition:fill-opacity .12s ease,stroke-opacity .12s ease;outline:none}",
      ".location-boundary-path:focus,.leaflet-interactive:focus,.leaflet-container path:focus{outline:none}",
      ".listing-card.is-under-option{border-color:#d97706;box-shadow:inset 0 0 0 1px rgba(217,119,6,.28)}",
      ".listing-card.is-new-listing{border-color:#f59e0b;box-shadow:0 0 0 2px rgba(245,158,11,.18)}",
      ".option-badge{display:inline-flex;align-items:center;border-radius:999px;padding:4px 8px;background:#d97706;color:#fff;font:700 11px/1 Arial,sans-serif;text-transform:uppercase;letter-spacing:.02em}",
      ".new-listing-panel{display:flex;align-items:center;gap:8px;white-space:nowrap}",
      ".new-listing-toggle{display:inline-flex;align-items:center;gap:8px;font:700 13px Arial,sans-serif;color:#17202a;white-space:nowrap}",
      ".new-listing-count{font:600 13px Arial,sans-serif;color:#5c6670}",
      ".new-badge-row{display:flex;align-items:center;gap:8px;margin-bottom:8px}",
      ".new-badge{display:inline-flex;align-items:center;border-radius:999px;padding:4px 8px;background:#f59e0b;color:#111827;font:800 11px/1 Arial,sans-serif;text-transform:uppercase;letter-spacing:.02em}",
      ".other-source-note{background:#eef7fb;border:1px solid #b8d9e8;border-radius:6px;padding:12px 14px;margin:18px 0;color:#253540}",
      ".source-diagnostic-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin:12px 0 20px}",
      ".source-diagnostic-item{background:#fff;border:1px solid #d9e0e4;border-radius:6px;padding:10px}",
      ".source-diagnostic-item strong{display:block;margin-bottom:4px}",
      ".source-badge-row{display:flex;align-items:center;gap:8px;margin-bottom:9px}",
      ".source-badge{display:inline-flex;align-items:center;border-radius:999px;padding:4px 8px;color:#fff;font:700 11px/1 Arial,sans-serif;text-transform:uppercase;letter-spacing:.02em}",
      ".source-badge-immoweb{background:#0b5c86}",
      ".source-badge-immovlan{background:#e11d48}",
      ".source-badge-zimmo{background:#7c3aed}",
      ".source-badge-agency{background:#2f6f3e}",
      ".source-badge-p2p{background:#d97706}",
      ".source-map-icon-wrap{background:transparent;border:0}",
      ".source-map-pin{display:block;width:18px;height:18px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);border:2px solid #fff;box-shadow:0 2px 7px rgba(0,0,0,.35)}",
      ".source-map-pin::after{content:'';position:absolute;width:6px;height:6px;border-radius:50%;background:rgba(255,255,255,.88);left:6px;top:6px}",
      ".source-map-pin-immoweb{background:#0b5c86}",
      ".source-map-pin-immovlan{background:#e11d48}",
      ".source-map-pin-zimmo{background:#7c3aed}",
      ".source-map-pin-agency{background:#2f6f3e}",
      ".source-map-pin-p2p{background:#d97706}",
      ".source-map-heart{display:flex;align-items:center;justify-content:center;width:24px;height:24px;background:transparent;border:0;font:700 24px/1 Arial,sans-serif;text-shadow:0 1px 0 #fff,0 -1px 0 #fff,1px 0 0 #fff,-1px 0 0 #fff,0 3px 8px rgba(0,0,0,.35)}",
      ".source-map-heart-immoweb{color:#0b5c86}",
      ".source-map-heart-immovlan{color:#e11d48}",
      ".source-map-heart-zimmo{color:#7c3aed}",
      ".source-map-heart-agency{color:#2f6f3e}",
      ".source-map-heart-p2p{color:#d97706}",
      ".source-map-star{display:flex;align-items:center;justify-content:center;width:25px;height:25px;background:transparent;border:0;font:800 25px/1 Arial,sans-serif;text-shadow:0 1px 0 #fff,0 -1px 0 #fff,1px 0 0 #fff,-1px 0 0 #fff,0 3px 8px rgba(0,0,0,.35)}",
      ".source-map-star-immoweb{color:#0b5c86}",
      ".source-map-star-immovlan{color:#e11d48}",
      ".source-map-star-zimmo{color:#7c3aed}",
      ".source-map-star-agency{color:#2f6f3e}",
      ".source-map-star-p2p{color:#d97706}",
      ".map-popup{min-width:245px;max-width:320px}",
      ".map-popup-head{display:grid;grid-template-columns:54px minmax(0,1fr) 30px;gap:7px;align-items:start;margin-bottom:6px}",
      ".map-popup-title-wrap{min-width:0}",
      ".map-popup-thumb{display:block;width:54px;height:42px;border-radius:5px;object-fit:cover;background:#eef3f6;color:#70808b;font:700 10px/42px Arial,sans-serif;text-align:center;overflow:hidden}",
      ".map-popup-source-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:6px}",
      ".map-popup-source{display:inline-flex;border-radius:999px;padding:3px 7px;background:#eef3f6;color:#253540;font:700 11px Arial,sans-serif;text-transform:uppercase}",
      ".map-popup-new{display:inline-flex;border-radius:999px;padding:3px 7px;background:#f59e0b;color:#111827;font:800 11px Arial,sans-serif;text-transform:uppercase}",
      ".map-popup-title{font:700 14px/1.3 Arial,sans-serif;color:#17202a;margin-bottom:5px}",
      ".map-popup-price{font:700 14px Arial,sans-serif;color:#0b513c;margin-bottom:6px}",
      ".favorite-toggle-button{display:flex;align-items:center;justify-content:center;width:28px;height:28px;border:1px solid #cfd8de;background:#fff;color:#64748b;border-radius:999px;font:700 17px/1 Arial,sans-serif;cursor:pointer;padding:0}",
      ".favorite-toggle-button.is-active{color:#e11d48;border-color:#e11d48;background:#fff5f7}",
      ".favorite-toggle-button:focus-visible{outline:3px solid rgba(225,29,72,.24);outline-offset:2px}",
      ".map-popup-details,.map-popup-address,.map-popup-contact{font:12px/1.35 Arial,sans-serif;color:#3d4852;margin-top:5px}",
      ".map-popup-routes{border-top:1px solid #e3e8ec;margin-top:9px;padding-top:8px;font:12px/1.35 Arial,sans-serif;color:#33424d}",
      ".map-popup-route-title{font-weight:700;color:#17202a;margin-bottom:5px}",
      ".map-popup-route-row{display:grid;grid-template-columns:1fr auto;gap:6px;align-items:center;margin-top:5px}",
      ".map-popup-route-row label{display:flex;align-items:center;gap:5px}",
      ".map-popup-route-row input{margin:0}",
      ".map-popup-route-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px}",
      ".route-compact-toggle{display:flex;align-items:center;gap:4px;border:1px solid #d8e0e5;border-radius:6px;padding:4px 5px;color:#253540;white-space:nowrap;min-width:0}",
      ".route-compact-toggle.is-disabled{opacity:.55;background:#f7f9fa}",
      ".route-compact-toggle input{margin:0;flex:0 0 auto}",
      ".route-compact-icon{font-size:13px;line-height:1}",
      ".route-compact-label{font-weight:700;overflow:hidden;text-overflow:ellipsis}",
      ".route-compact-time{color:#5e6b75;font-size:11px;margin-left:auto}",
      ".map-popup-route-note{font-size:11px;color:#66737d;margin-top:5px}",
      ".map-popup-route-legend{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;font-size:11px;color:#4b5563}",
      ".transit-swatch{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:3px;vertical-align:-1px}",
      ".route-preview-hide-popups .leaflet-popup,.route-preview-hide-popups .leaflet-popup-pane{opacity:0;pointer-events:none}",
      ".route-preview-status{background:rgba(255,255,255,.96);border:1px solid #cbd5df;border-radius:7px;box-shadow:0 8px 24px rgba(0,0,0,.22);padding:8px 10px;max-width:310px;font:12px/1.35 Arial,sans-serif;color:#17202a}",
      ".route-preview-status strong{display:block;font-size:13px;margin-bottom:3px}",
      ".route-preview-status span{display:block;color:#44515d}",
      ".route-preview-status button{position:absolute;right:5px;top:4px;border:0;background:transparent;color:#4b5563;font:700 16px/1 Arial,sans-serif;padding:2px 5px;cursor:pointer}",
      ".route-stop-tooltip{background:rgba(255,255,255,.96);border:1px solid #cbd5df;border-radius:5px;box-shadow:0 4px 14px rgba(0,0,0,.18);color:#17202a;font:700 11px Arial,sans-serif;padding:3px 6px}",
      ".route-stop-tooltip::before{display:none}",
      ".map-popup-actions{margin-top:8px}",
      ".map-popup-actions button{border:0;background:#fff;color:#0b5c86;font:600 12px Arial,sans-serif;padding:0}",
      ".listing-contact-details{margin-top:10px;background:#f4f7f8;border-radius:6px;padding:8px 10px;color:#33424d}",
      ".listing-contact-details summary{cursor:pointer;font-weight:700;color:#0b5c86}",
      "@media(max-width:1100px){.price-filter-panel{grid-template-columns:auto minmax(150px,1fr) auto}.filter-toggle,.filter-source-counts{grid-column:auto}.location-filter-head{flex-wrap:wrap}.location-distance-filter{min-width:300px}}",
      "@media(max-width:760px){.search-mode-switch{width:100%}.search-mode-switch-label{width:100%}.search-mode-buttons{display:grid;grid-template-columns:1fr 1fr;width:100%}.price-filter-panel{grid-template-columns:1fr}.price-filter-panel>div:first-child{display:block;white-space:normal}.price-filter-count{display:block;margin:4px 0 0}.price-filter-inputs{justify-content:flex-start;flex-wrap:wrap}.price-filter-inputs input{width:min(140px,100%)}.filter-source-counts{white-space:normal}.location-distance-filter{grid-template-columns:1fr;align-items:start;min-width:100%}.location-distance-value{justify-self:start}}",
      "@media(max-width:680px){html,body{max-width:100%;overflow-x:hidden}main{width:100%;max-width:100%;box-sizing:border-box;padding:12px;padding-left:max(12px,env(safe-area-inset-left));padding-right:max(12px,env(safe-area-inset-right));padding-bottom:24px}h1{font-size:23px;line-height:1.2;overflow-wrap:anywhere}h2{font-size:19px;line-height:1.25}.meta,.note,.listing-title,.contact,.facts,.links{overflow-wrap:anywhere;word-break:break-word}.cards{grid-template-columns:minmax(0,1fr);width:100%}.listing-card,.listing-body,.photo-strip{min-width:0;max-width:100%;box-sizing:border-box}.photo-strip img{width:min(76vw,280px);height:auto;aspect-ratio:4/3}.search-mode-button{padding:10px 8px;min-width:0}.pwa-controls{position:static;left:auto;right:auto;bottom:auto;z-index:auto;display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:12px;padding:8px 0 12px}.pwa-controls button{width:100%;min-width:0}.pwa-status{left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom));max-width:none}#map{height:min(58vh,420px);min-height:300px;width:100%}.map-tools,.map-legend{width:100%}.map-toggle{max-width:100%;box-sizing:border-box}.responsive-data-table{display:block;width:100%;max-width:100%;background:transparent;border-collapse:separate}.responsive-data-table thead{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}.responsive-data-table tbody{display:grid;width:100%;gap:10px}.responsive-data-table tr{display:block;width:100%;box-sizing:border-box;background:#fff;border:1px solid #d8dee3;border-radius:8px;overflow:hidden}.responsive-data-table td{display:grid;grid-template-columns:minmax(92px,36%) minmax(0,1fr);gap:10px;width:100%;box-sizing:border-box;border:0;border-bottom:1px solid #edf0f2;padding:8px 10px;overflow-wrap:anywhere;word-break:break-word}.responsive-data-table td:last-child{border-bottom:0}.responsive-data-table td:empty{display:none}.responsive-data-table td::before{content:attr(data-label);font-weight:700;color:#4d5963}.responsive-data-table a,.responsive-data-table button{max-width:100%;overflow-wrap:anywhere;word-break:break-word}}"
    ].join("");
    document.head.appendChild(style);

    const controls = document.createElement("div");
    controls.id = "pwaControls";
    controls.className = "pwa-controls";

    const refreshButton = document.createElement("button");
    refreshButton.type = "button";
    refreshButton.textContent = "Verifier";
    refreshButton.addEventListener("click", function () {
      checkForNewListings(true);
    });
    controls.appendChild(refreshButton);

    const updateButton = document.createElement("button");
    updateButton.type = "button";
    updateButton.textContent = "Actualiser app";
    updateButton.addEventListener("click", hardRefreshApplication);
    controls.appendChild(updateButton);

    if ("Notification" in window) {
      const notificationButton = document.createElement("button");
      notificationButton.type = "button";
      notificationButton.textContent = "Notifications";
      notificationButton.addEventListener("click", requestNotifications);
      controls.appendChild(notificationButton);
    }

    const installButton = document.createElement("button");
    installButton.type = "button";
    installButton.id = "pwaInstallFloatingButton";
    installButton.className = "primary";
    installButton.textContent = "Installer";
    installButton.hidden = isStandalone();
    installButton.addEventListener("click", promptInstall);
    controls.appendChild(installButton);

    document.body.appendChild(controls);
    injectSearchModeSwitch();
  }

  function updateSearchModeSwitch() {
    document.querySelectorAll("[data-search-mode]").forEach(function (button) {
      const active = button.dataset.searchMode === currentSearchMode;
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function injectSearchModeSwitch() {
    let switcher = document.getElementById("searchModeSwitch");
    if (!switcher) {
      switcher = document.createElement("section");
      switcher.id = "searchModeSwitch";
      switcher.className = "search-mode-switch";
      switcher.setAttribute("aria-label", "Type de bien recherché");
      switcher.innerHTML = [
        "<span class='search-mode-switch-label'>Recherche</span>",
        "<div class='search-mode-buttons'>",
        "<button type='button' class='search-mode-button' data-search-mode='house'>Maisons</button>",
        "<button type='button' class='search-mode-button' data-search-mode='land'>Terrains à bâtir</button>",
        "</div>"
      ].join("");
      switcher.addEventListener("click", function (event) {
        const button = event.target.closest("[data-search-mode]");
        if (button) {
          setSearchMode(button.dataset.searchMode);
        }
      });
      const heading = document.querySelector("main h1") || document.querySelector("h1");
      if (heading && heading.parentNode) {
        heading.parentNode.insertBefore(switcher, heading.nextSibling);
      } else {
        (document.querySelector("main") || document.body).prepend(switcher);
      }
    }
    updateSearchModeSwitch();
  }

  async function setSearchMode(mode) {
    if (!SEARCH_MODES[mode] || mode === currentSearchMode) {
      return;
    }
    const previousMode = currentSearchMode;
    currentSearchMode = mode;
    try {
      localStorage.setItem(SEARCH_MODE_KEY, mode);
    } catch (error) {
    }
    currentPriceMax = null;
    currentPriceConfigMax = null;
    latestPayload = null;
    openingBaselineCache = null;
    newListingIds = new Set();
    updateSearchModeSwitch();
    showStatus("Chargement de la recherche « " + activeSearchProfile().label + " »…");
    try {
      await refreshReportData(false);
      showStatus("Carte et liste mises à jour : " + activeSearchProfile().label + ".");
    } catch (error) {
      currentSearchMode = previousMode;
      try {
        localStorage.setItem(SEARCH_MODE_KEY, previousMode);
      } catch (storageError) {
      }
      updateSearchModeSwitch();
      showStatus("La recherche demandée est momentanément indisponible.");
    }
  }

  async function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) {
      return null;
    }
    const registration = await navigator.serviceWorker.register("sw.js");
    registration.addEventListener("updatefound", function () {
      const installing = registration.installing;
      if (!installing) {
        return;
      }
      installing.addEventListener("statechange", function () {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          showStatus("Nouvelle version prete. Touche Actualiser app.");
        }
      });
    });
    if (registration.waiting) {
      showStatus("Nouvelle version prete. Touche Actualiser app.");
    }
    try {
      await registration.update();
    } catch (error) {
    }
    if ("periodicSync" in registration) {
      try {
        await registration.periodicSync.register("check-listings", {
          minInterval: 24 * 60 * 60 * 1000
        });
      } catch (error) {
        // Android/Chrome may refuse this unless the PWA is installed and eligible.
      }
    }
    return registration;
  }

  function showStatus(message) {
    let node = document.getElementById("pwaStatus");
    if (!node) {
      node = document.createElement("div");
      node.id = "pwaStatus";
      node.className = "pwa-status";
      document.body.appendChild(node);
    }
    node.textContent = message;
    window.setTimeout(function () {
      if (node && node.parentNode) {
        node.parentNode.removeChild(node);
      }
    }, 9000);
  }

  async function hardRefreshApplication() {
    try {
      if ("serviceWorker" in navigator) {
        const registration = await navigator.serviceWorker.getRegistration();
        if (registration && registration.waiting) {
          registration.waiting.postMessage({ type: "SKIP_WAITING" });
        }
        if (registration && registration.active) {
          registration.active.postMessage({ type: "CLEAR_RUNTIME_CACHE" });
          await registration.update();
        }
      }
      if ("caches" in window) {
        const names = await caches.keys();
        await Promise.all(names.filter(function (name) {
          return name.indexOf("veille-immo-pwa-") === 0;
        }).map(function (name) {
          return caches.delete(name);
        }));
      }
    } catch (error) {
    }
    window.location.replace(window.location.pathname + "?refresh=" + Date.now());
  }

  function seenIdsFromStorage() {
    try {
      return new Set(JSON.parse(localStorage.getItem(modeStorageKey(STORAGE_KEY)) || "[]"));
    } catch (error) {
      return new Set();
    }
  }

  function saveSeenIds(ids) {
    localStorage.setItem(modeStorageKey(STORAGE_KEY), JSON.stringify(Array.from(ids)));
    localStorage.setItem(modeStorageKey(INIT_KEY), "1");
  }

  function listingNewId(listing) {
    return listingDedupeKey(listing) || String(listing && listing.id || "").trim();
  }

  function storedIdSet(key) {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || "[]");
      return {
        available: Array.isArray(parsed),
        ids: new Set(Array.isArray(parsed) ? parsed.filter(Boolean).map(String) : [])
      };
    } catch (error) {
      return { available: false, ids: new Set() };
    }
  }

  function listingLaunchIds(listing) {
    const ids = [];
    const stable = listingNewId(listing);
    const raw = String(listing && listing.id || "").trim();
    if (stable) {
      ids.push(stable);
    }
    if (raw && raw !== stable) {
      ids.push(raw);
    }
    return ids;
  }

  function parseListingDateValue(value) {
    if (value == null || value === "") {
      return null;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return value < 100000000000 ? value * 1000 : value;
    }
    const raw = String(value).trim();
    if (!raw) {
      return null;
    }
    if (/^\d{10,13}$/.test(raw)) {
      const numeric = Number(raw);
      return numeric < 100000000000 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function listingPublicationInfo(listing) {
    if (!listing || typeof listing !== "object") {
      return null;
    }
    const fields = [
      "publicationDate",
      "publishedAt",
      "publishedDate",
      "datePublished",
      "createdAt",
      "creationDate",
      "firstSeenAt",
      "firstSeen",
      "listedAt",
      "listingDate",
      "date"
    ];
    for (const field of fields) {
      const parsed = parseListingDateValue(listing[field]);
      if (parsed) {
        return {
          field: field,
          rawValue: listing[field],
          time: parsed,
          iso: new Date(parsed).toISOString()
        };
      }
    }
    return null;
  }

  function listingPublicationTime(listing) {
    const info = listingPublicationInfo(listing);
    return info ? info.time : null;
  }

  function listingIsRecentByPublicationOnly(listing, now) {
    const publishedAt = listingPublicationTime(listing);
    return Boolean(publishedAt && publishedAt <= now && now - publishedAt <= NEW_LISTING_MAX_AGE_MS);
  }

  function listingNewRuleMatch(listing, presentBefore, now) {
    const publication = listingPublicationInfo(listing);
    const recentByPublication = Boolean(publication && publication.time <= now && now - publication.time <= NEW_LISTING_MAX_AGE_MS);
    if (presentBefore && !recentByPublication) {
      return null;
    }
    return {
      reason: presentBefore ? "publication-fiable-72h" : (recentByPublication ? "absent-ouverture-precedente-et-publication-fiable-72h" : "absent-ouverture-precedente"),
      publication: publication ? {
        field: publication.field,
        rawValue: publication.rawValue,
        iso: publication.iso,
        ageHours: Math.round(((now - publication.time) / (60 * 60 * 1000)) * 10) / 10,
        within72h: recentByPublication
      } : null
    };
  }

  function listingMatchesNewListingRule(listing, presentBefore, now) {
    return Boolean(listingNewRuleMatch(listing, presentBefore, now));
  }

  function currentLaunchIdSet(payload) {
    const ids = new Set();
    (Array.isArray(payload && payload.listings) ? payload.listings : []).forEach(function (listing) {
      listingLaunchIds(listing).forEach(function (id) {
        ids.add(id);
      });
    });
    return ids;
  }

  function previousLaunchIdsFromStorage() {
    const explicit = storedIdSet(modeStorageKey(LAST_LAUNCH_KEY));
    if (explicit.available) {
      return { available: explicit.ids.size > 0, ids: explicit.ids, source: "previous-launch" };
    }
    const migrated = storedIdSet(modeStorageKey(STORAGE_KEY));
    return {
      available: localStorage.getItem(modeStorageKey(INIT_KEY)) === "1" && migrated.ids.size > 0,
      ids: migrated.ids,
      source: "seen-ids-migration"
    };
  }

  function openingBaselineFromSession() {
    try {
      const raw = sessionStorage.getItem(modeStorageKey(OPENING_BASELINE_KEY));
      if (!raw) {
        return null;
      }
      const parsed = JSON.parse(raw);
      return {
        available: Boolean(parsed && parsed.available),
        ids: new Set(Array.isArray(parsed && parsed.ids) ? parsed.ids.filter(Boolean).map(String) : []),
        source: String(parsed && parsed.source || "opening-session")
      };
    } catch (error) {
      return null;
    }
  }

  function saveOpeningBaselineToSession(baseline) {
    try {
      sessionStorage.setItem(modeStorageKey(OPENING_BASELINE_KEY), JSON.stringify({
        available: Boolean(baseline && baseline.available),
        source: baseline && baseline.source || "none",
        ids: Array.from(baseline && baseline.ids ? baseline.ids : [])
      }));
    } catch (error) {
    }
  }

  function openingBaselineIds() {
    const sessionBaseline = openingBaselineFromSession();
    if (sessionBaseline) {
      openingBaselineCache = sessionBaseline;
      return openingBaselineCache;
    }
    if (openingBaselineCache) {
      return openingBaselineCache;
    }
    const previous = previousLaunchIdsFromStorage();
    openingBaselineCache = {
      available: previous.available,
      ids: previous.ids,
      source: previous.available ? previous.source : "no-previous-opening"
    };
    saveOpeningBaselineToSession(openingBaselineCache);
    return openingBaselineCache;
  }

  function saveCurrentLaunchSnapshot(payload) {
    const ids = currentLaunchIdSet(payload);
    if (!ids.size) {
      return;
    }
    try {
      localStorage.setItem(modeStorageKey(LAST_LAUNCH_KEY), JSON.stringify(Array.from(ids)));
    } catch (error) {
    }
  }

  function loadNewOnlyPreference() {
    try {
      showNewListingsOnly = localStorage.getItem(NEW_ONLY_KEY) === "1";
    } catch (error) {
      showNewListingsOnly = false;
    }
  }

  function saveNewOnlyPreference() {
    try {
      localStorage.setItem(NEW_ONLY_KEY, showNewListingsOnly ? "1" : "0");
    } catch (error) {
    }
  }

  function updateNewListingState(payload) {
    const listings = Array.isArray(payload && payload.listings) ? payload.listings : [];
    const publishedSnapshot = payload && payload.newListings;
    const publishedIds = publishedSnapshot && Array.isArray(publishedSnapshot.ids)
      ? new Set(publishedSnapshot.ids.filter(Boolean).map(String))
      : null;
    const previous = openingBaselineIds();
    const nextNewIds = new Set();
    const nextNewDetails = {};
    const now = Date.now();

    listings.forEach(function (listing) {
      const id = listingNewId(listing);
      const launchIds = listingLaunchIds(listing);
      if (!id || !launchIds.length) {
        return;
      }
      const reasons = [];
      let publication = null;
      const inPublishedDailySnapshot = publishedIds
        ? launchIds.some(function (candidate) { return publishedIds.has(candidate); })
        : false;
      if (inPublishedDailySnapshot) {
        reasons.push("absent-rapport-quotidien-precedent");
      }
      const presentBefore = previous.available
        ? launchIds.some(function (candidate) { return previous.ids.has(candidate); })
        : true;
      const match = listingNewRuleMatch(listing, presentBefore, now);
      if (match) {
        reasons.push(match.reason);
        publication = match.publication;
      }
      if (reasons.length) {
        nextNewIds.add(id);
        nextNewDetails[id] = {
          reason: Array.from(new Set(reasons)).join("+"),
          publication: publication
        };
      }
    });

    newListingIds = nextNewIds;
    newListingDetails = nextNewDetails;
    newListingPreviousSource = publishedIds && previous.available ? "previous-opening-and-daily-report" : (publishedIds ? "previous-daily-report" : previous.source);
    newListingPreviousCount = publishedIds
      ? Number(publishedSnapshot.baselineCount || Math.max(0, listings.length - nextNewIds.size))
      : previous.ids.size;
    saveCurrentLaunchSnapshot(payload);
    if (newListingIds.size === 0 && showNewListingsOnly) {
      showNewListingsOnly = false;
      saveNewOnlyPreference();
    }
    window.veilleImmoNewListings = Array.from(newListingIds);
    window.veilleImmoNewListingState = {
      count: newListingIds.size,
      only: showNewListingsOnly,
      ids: Array.from(newListingIds),
      criterion: "absent-ouverture-precedente-ou-publication-fiable-72h" + (publishedIds ? "-ou-rapport-precedent" : ""),
      details: newListingDetails,
      previousSource: newListingPreviousSource,
      previousCount: newListingPreviousCount
    };
  }

  function listingIsNew(listing) {
    const id = listingNewId(listing);
    return Boolean(id && newListingIds.has(id));
  }

  function listingPassesNewFilter(listing) {
    return !showNewListingsOnly || listingIsNew(listing);
  }

  function renderNewListingBadge(listing) {
    return listingIsNew(listing) ? "<div class='new-badge-row'><span class='new-badge'>Nouveau</span></div>" : "";
  }

  function updateNewListingControls() {
    const toggle = document.getElementById("newListingsOnlyToggle");
    const count = document.getElementById("newListingsCount");
    if (toggle) {
      toggle.checked = showNewListingsOnly;
      toggle.disabled = newListingIds.size === 0;
    }
    if (count) {
      count.textContent = newListingIds.size ? newListingIds.size + " nouvelle(s) detectee(s)" : "Aucune nouveaute detectee";
    }
    window.veilleImmoNewListingState = {
      count: newListingIds.size,
      only: showNewListingsOnly,
      ids: Array.from(newListingIds),
      criterion: "absent-ouverture-precedente-ou-publication-fiable-72h" + (newListingPreviousSource.indexOf("daily-report") !== -1 ? "-ou-rapport-precedent" : ""),
      details: newListingDetails,
      previousSource: newListingPreviousSource,
      previousCount: newListingPreviousCount
    };
  }

  function refreshNewListingUi(payload) {
    const byCardKey = listingByCardKey(payload || latestPayload || {});
    document.querySelectorAll(".listing-card").forEach(function (card) {
      const id = String(card.id || "");
      const bare = id.replace(/^listing-other-/, "").replace(/^listing-/, "");
      const listing = byCardKey[id] || byCardKey[bare] || byCardKey["listing-" + bare] || byCardKey["listing-other-" + bare] || null;
      const active = Boolean(listing && listingIsNew(listing));
      const body = card.querySelector(".listing-body");
      const badge = card.querySelector(".new-badge-row");
      card.classList.toggle("is-new-listing", active);
      if (active && body && !badge) {
        body.insertAdjacentHTML("afterbegin", renderNewListingBadge(listing));
      } else if (!active && badge) {
        badge.remove();
      }
    });
  }

  function injectNewListingFilter() {
    let panel = document.getElementById("newListingFilterPanel");
    if (!panel) {
      panel = document.createElement("section");
      panel.id = "newListingFilterPanel";
      panel.className = "new-listing-panel";
      panel.innerHTML = [
        "<label class='new-listing-toggle'><input id='newListingsOnlyToggle' type='checkbox'> Nouveautes uniquement</label>",
        "<span id='newListingsCount' class='new-listing-count' aria-live='polite'></span>"
      ].join("");
      const map = document.getElementById("map");
      let anchor = map;
      while (anchor && !(anchor.tagName && /^H[1-6]$/i.test(anchor.tagName) && /Carte/i.test(anchor.textContent || ""))) {
        anchor = anchor.previousElementSibling;
      }
      anchor = anchor || map;
      if (anchor && anchor.parentNode) {
        anchor.parentNode.insertBefore(panel, anchor);
      }
    }

    const toggle = document.getElementById("newListingsOnlyToggle");
    if (toggle && !toggle.dataset.newListingFilterBound) {
      toggle.dataset.newListingFilterBound = "1";
      toggle.addEventListener("change", function () {
        showNewListingsOnly = toggle.checked;
        saveNewOnlyPreference();
        applyPriceFilter();
      });
    }
    updateNewListingControls();
  }

  function loadFavoriteListingIds() {
    try {
      const stored = JSON.parse(localStorage.getItem(FAVORITES_KEY) || "[]");
      favoriteListingIds = new Set(Array.isArray(stored) ? stored.filter(Boolean) : []);
    } catch (error) {
      favoriteListingIds = new Set();
    }
    window.veilleImmoFavorites = Array.from(favoriteListingIds);
  }

  function saveFavoriteListingIds() {
    try {
      localStorage.setItem(FAVORITES_KEY, JSON.stringify(Array.from(favoriteListingIds)));
    } catch (error) {
    }
    window.veilleImmoFavorites = Array.from(favoriteListingIds);
  }

  async function fetchResults() {
    const resultsFile = configuredSearchMode(latestConfig).resultsFile || activeSearchProfile().resultsFile;
    if (location.hostname === "appassets.androidplatform.net") {
      try {
        const remote = await fetch("https://lmpg-devel.github.io/veille-immo-report/" + resultsFile + "?t=" + Date.now(), {
          cache: "no-store", signal: AbortSignal.timeout(12000)
        });
        if (!remote.ok) throw new Error("HTTP " + remote.status);
        const payload = await remote.json();
        if (!Array.isArray(payload.listings) || !payload.listings.length) throw new Error("Empty remote results");
        return normalizeResultsPayload(payload);
      } catch (error) {
        // Bundled data remains available offline; the banner retains its real date.
      }
    }
    const response = await fetch(resultsFile + "?t=" + Date.now(), {
      cache: "no-store",
      headers: { "Accept": "application/json" }
    });
    if (!response.ok) {
      throw new Error("HTTP " + response.status);
    }
    return normalizeResultsPayload(await response.json());
  }

  function listingDedupeKey(listing) {
    return listingUrlKey(listing && listing.url) || String(listing && listing.id || "").trim().toLowerCase();
  }

  function listingTransitKey(listing) {
    return listingDedupeKey(listing);
  }

  function listingFavoriteId(listing) {
    return listingDedupeKey(listing);
  }

  function listingIsFavorite(listing) {
    const id = listingFavoriteId(listing);
    return Boolean(id && favoriteListingIds.has(id));
  }

  function setFavoriteListing(id, active) {
    const key = String(id || "").trim();
    if (!key) {
      return;
    }
    if (active) {
      favoriteListingIds.add(key);
    } else {
      favoriteListingIds.delete(key);
    }
    saveFavoriteListingIds();
    refreshFavoriteUi();
  }

  function dedupeListings(listings) {
    const seen = new Set();
    return (Array.isArray(listings) ? listings : []).filter(function (listing) {
      const key = listingDedupeKey(listing);
      if (!key) {
        return true;
      }
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }

  function normalizeResultsPayload(payload) {
    const raw = Array.isArray(payload && payload.listings) ? payload.listings : [];
    const listings = dedupeListings(raw);
    return Object.assign({}, payload || {}, {
      listings: listings,
      count: listings.length,
      duplicateCount: Math.max(0, raw.length - listings.length)
    });
  }

  async function fetchConfig() {
    const response = await fetch(CONFIG_URL + "?t=" + Date.now(), {
      cache: "no-store",
      headers: { "Accept": "application/json" }
    });
    if (!response.ok) {
      throw new Error("HTTP " + response.status);
    }
    return response.json();
  }

  async function fetchLocationBoundaries() {
    const response = await fetch(LOCATION_BOUNDARIES_URL + "?t=" + Date.now(), {
      cache: "no-store",
      headers: { "Accept": "application/geo+json, application/json" }
    });
    if (!response.ok) {
      throw new Error("HTTP " + response.status);
    }
    const data = await response.json();
    if (!data || !Array.isArray(data.features)) {
      return { type: "FeatureCollection", features: [] };
    }
    return data;
  }

  async function fetchLocationDistances() {
    const response = await fetch(LOCATION_DISTANCES_URL + "?t=" + Date.now(), {
      cache: "no-store",
      headers: { "Accept": "application/json" }
    });
    if (!response.ok) {
      throw new Error("HTTP " + response.status);
    }
    const data = await response.json();
    if (!data || !data.distances) {
      return { schemaVersion: 1, distances: {} };
    }
    return data;
  }

  async function fetchTransitRoutes() {
    const response = await fetch(TRANSIT_ROUTES_URL + "?t=" + Date.now(), {
      cache: "no-store",
      headers: { "Accept": "application/json" }
    });
    if (!response.ok) {
      throw new Error("HTTP " + response.status);
    }
    return response.json();
  }

  function listingText(listing) {
    const price = listing.price ? new Intl.NumberFormat("fr-BE").format(listing.price) + " EUR" : "Prix inconnu";
    const locality = listing.locality || "Commune inconnue";
    return price + " - " + locality;
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatPrice(value) {
    const number = Number(value || 0);
    return number > 0 ? new Intl.NumberFormat("fr-BE").format(number) + " EUR" : "Prix a verifier";
  }

  function formatDate(value) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) {
      return "";
    }
    return date.toLocaleString("fr-BE", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function clampPrice(value, min, max) {
    const number = Number(value || 0);
    if (!Number.isFinite(number) || number <= 0) {
      return max;
    }
    return Math.min(max, Math.max(min, Math.round(number / 1000) * 1000));
  }

  function configuredPriceMax(config) {
    const mode = configuredSearchMode(config);
    return Number(mode.maxPrice || (config && config.maxPrice) || DEFAULT_MAX_PRICE);
  }

  function priceBounds(payload, config) {
    const listings = Array.isArray(payload && payload.listings) ? payload.listings : [];
    const prices = listings.map(function (listing) {
      return Number(listing.price || 0);
    }).filter(function (price) {
      return Number.isFinite(price) && price > 0;
    });
    const max = configuredPriceMax(config);
    const min = Math.max(0, Math.floor((prices.length ? Math.min.apply(null, prices) : 0) / 5000) * 5000);
    return { min: min, max: max };
  }

  function storedPriceMax(bounds, config) {
    const configMax = configuredPriceMax(config);
    try {
      const storedRaw = localStorage.getItem(modeStorageKey(PRICE_FILTER_KEY));
      const storedConfigMax = Number(localStorage.getItem(modeStorageKey(PRICE_FILTER_CONFIG_KEY)) || 0);
      if (!storedRaw || storedConfigMax !== configMax) {
        const migrated = clampPrice(configMax, bounds.min, bounds.max);
        saveStoredPriceMax(migrated, config);
        return migrated;
      }
      const stored = Number(storedRaw || 0);
      return clampPrice(stored || configMax, bounds.min, bounds.max);
    } catch (error) {
      return clampPrice(configMax, bounds.min, bounds.max);
    }
  }

  function saveStoredPriceMax(value, config) {
    try {
      localStorage.setItem(modeStorageKey(PRICE_FILTER_KEY), String(value));
      localStorage.setItem(modeStorageKey(PRICE_FILTER_CONFIG_KEY), String(configuredPriceMax(config || latestConfig)));
    } catch (error) {
    }
  }

  function storedShowOption() {
    try {
      return localStorage.getItem(SHOW_OPTION_KEY) === "1";
    } catch (error) {
      return false;
    }
  }

  function listingUrlKey(url) {
    const raw = String(url || "").trim();
    if (!raw) {
      return "";
    }
    try {
      const parsed = new URL(raw, window.location.href);
      return (parsed.origin + parsed.pathname).toLowerCase();
    } catch (error) {
      return raw.split(/[?#]/)[0].toLowerCase();
    }
  }

  function listingCardKeys(listing) {
    const keys = [];
    if (listing.id) {
      keys.push("listing-" + listing.id);
      keys.push("listing-other-" + listing.id);
      keys.push(String(listing.id));
    }
    if (listing.url) {
      keys.push("listing-other-" + listing.url);
      keys.push(String(listing.url));
    }
    return keys;
  }

  function listingIsWithinPrice(listing, maxPrice) {
    const price = Number(listing && listing.price || 0);
    return Number.isFinite(price) && price > 0 && price <= maxPrice;
  }

  function listingOptionText(listing) {
    return [
      listing && listing.availability,
      listing && listing.optionStatus,
      listing && listing.status,
      listing && listing.saleStatus,
      listing && listing.transactionStatus,
      listing && listing.title
    ].filter(Boolean).join(" ");
  }

  function listingIsUnderOption(listing) {
    if (!listing) {
      return false;
    }
    if (listing.isUnderOption === true || listing.underOption === true || listing.option === true) {
      return true;
    }
    const text = listingOptionText(listing);
    return /\b(sous[-\s]?option|optionn(?:e|é|ee|ée)|onder\s+optie|under\s+option|sale\s+agreed|reserved|r(?:e|é)serv(?:e|é|ee|ée)|compromis)\b/i.test(text);
  }

  function listingPassesOptionFilter(listing) {
    return showOptionListings || !listingIsUnderOption(listing);
  }

  function locationKey(value) {
    return slugForPath(value);
  }

  function listingLocationCandidates(listing) {
    return [
      listing && listing.requestedLocation,
      listing && listing.locality,
      listing && listing.postalCode,
      listing && listing.address,
      listing && listing.title
    ].filter(Boolean).map(locationKey).filter(Boolean);
  }

  function locationAliases(location) {
    const aliases = [
      location && location.name,
      location && location.postalCode,
      location && location.immowebSlug,
      location && location.zimmoSlug,
      location && location.immovlanSlug
    ];
    if (Array.isArray(location && location.aliases)) {
      location.aliases.forEach(function (alias) {
        aliases.push(alias);
      });
    }
    return aliases.filter(Boolean).map(locationKey).filter(Boolean);
  }

  function configLocations(config) {
    return Array.isArray(config && config.locations) ? config.locations : [];
  }

  function defaultLocationKeys(config) {
    return configLocations(config).map(function (location) {
      return locationKey(location.name || location.postalCode || "");
    }).filter(Boolean);
  }

  function selectedLocationsFromStorage(config) {
    const validKeys = new Set(defaultLocationKeys(config));
    try {
      const stored = JSON.parse(localStorage.getItem(LOCATION_FILTER_KEY) || "null");
      if (Array.isArray(stored)) {
        return new Set(stored.filter(function (key) { return validKeys.has(key); }));
      }
    } catch (error) {
    }
    return new Set(validKeys);
  }

  function saveSelectedLocations() {
    try {
      localStorage.setItem(LOCATION_FILTER_KEY, JSON.stringify(Array.from(selectedLocationKeys || [])));
    } catch (error) {
    }
  }

  function clampLocationDistanceKm(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return DEFAULT_LOCATION_DISTANCE_KM;
    }
    return Math.max(0, Math.min(MAX_LOCATION_DISTANCE_KM, Math.round(numeric)));
  }

  function storedLocationDistanceKm() {
    try {
      const stored = localStorage.getItem(LOCATION_DISTANCE_KEY);
      if (stored != null && stored !== "") {
        return clampLocationDistanceKm(stored);
      }
    } catch (error) {
    }
    return DEFAULT_LOCATION_DISTANCE_KM;
  }

  function saveLocationDistanceKm(value) {
    try {
      localStorage.setItem(LOCATION_DISTANCE_KEY, String(clampLocationDistanceKm(value)));
    } catch (error) {
    }
  }

  function locationDistanceEntry(key) {
    const distances = latestLocationDistances && latestLocationDistances.distances ? latestLocationDistances.distances : {};
    return distances[key] || null;
  }

  function locationKeysWithinDistanceKm(value, config) {
    const limit = clampLocationDistanceKm(value);
    const distances = latestLocationDistances && latestLocationDistances.distances ? latestLocationDistances.distances : null;
    if (!distances || !Object.keys(distances).length) {
      return defaultLocationKeys(config);
    }
    return configLocations(config).map(function (location) {
      return locationKey(location.name || location.postalCode || "");
    }).filter(function (key) {
      const entry = locationDistanceEntry(key);
      const km = entry ? Number(entry.km) : NaN;
      return key && Number.isFinite(km) && km <= limit + 1e-9;
    });
  }

  function updateLocationDistanceUi() {
    const value = currentLocationDistanceKm == null ? storedLocationDistanceKm() : clampLocationDistanceKm(currentLocationDistanceKm);
    const slider = document.getElementById("locationDistanceSlider");
    const output = document.getElementById("locationDistanceValue");
    if (slider) {
      slider.value = String(value);
      slider.setAttribute("aria-valuetext", value + " km");
    }
    if (output) {
      output.textContent = value + " km";
    }
    window.veilleImmoLocationDistanceState = {
      km: value,
      selected: selectedLocationKeys ? selectedLocationKeys.size : 0,
      available: Boolean(latestLocationDistances && latestLocationDistances.distances)
    };
  }

  function setLocationDistanceKm(value) {
    currentLocationDistanceKm = clampLocationDistanceKm(value);
    saveLocationDistanceKm(currentLocationDistanceKm);
    setSelectedLocations(locationKeysWithinDistanceKm(currentLocationDistanceKm, latestConfig));
    updateLocationDistanceUi();
  }

  function boundaryFeatureByKey(key) {
    const features = latestLocationBoundaries && Array.isArray(latestLocationBoundaries.features)
      ? latestLocationBoundaries.features
      : [];
    for (let index = 0; index < features.length; index += 1) {
      if (locationBoundaryKey(features[index]) === key) {
        return features[index];
      }
    }
    return null;
  }

  function pointInRing(lon, lat, ring) {
    let inside = false;
    if (!Array.isArray(ring) || ring.length < 4) {
      return false;
    }
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      const xi = Number(ring[i][0]);
      const yi = Number(ring[i][1]);
      const xj = Number(ring[j][0]);
      const yj = Number(ring[j][1]);
      const intersects = ((yi > lat) !== (yj > lat))
        && (lon < ((xj - xi) * (lat - yi)) / ((yj - yi) || 1e-12) + xi);
      if (intersects) {
        inside = !inside;
      }
    }
    return inside;
  }

  function pointInPolygonCoordinates(lon, lat, polygon) {
    if (!Array.isArray(polygon) || !polygon.length || !pointInRing(lon, lat, polygon[0])) {
      return false;
    }
    for (let index = 1; index < polygon.length; index += 1) {
      if (pointInRing(lon, lat, polygon[index])) {
        return false;
      }
    }
    return true;
  }

  function pointInFeature(lon, lat, feature) {
    const geometry = feature && feature.geometry;
    if (!geometry) {
      return false;
    }
    if (geometry.type === "Polygon") {
      return pointInPolygonCoordinates(lon, lat, geometry.coordinates);
    }
    if (geometry.type === "MultiPolygon") {
      return geometry.coordinates.some(function (polygon) {
        return pointInPolygonCoordinates(lon, lat, polygon);
      });
    }
    return false;
  }

  function listingPassesSelectedBoundary(listing) {
    const lat = Number(listing && listing.latitude);
    const lon = Number(listing && listing.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return null;
    }
    let checkedAnyBoundary = false;
    const keys = Array.from(selectedLocationKeys || []);
    return keys.some(function (key) {
      const feature = boundaryFeatureByKey(key);
      if (!feature) {
        return false;
      }
      checkedAnyBoundary = true;
      return pointInFeature(lon, lat, feature);
    }) || (checkedAnyBoundary ? false : null);
  }

  function listingPassesLocationFilter(listing) {
    const locations = configLocations(latestConfig);
    if (!locations.length || !selectedLocationKeys) {
      return true;
    }
    if (selectedLocationKeys.size === 0) {
      return false;
    }
    const boundaryMatch = listingPassesSelectedBoundary(listing);
    if (boundaryMatch !== null) {
      return boundaryMatch;
    }
    const candidates = listingLocationCandidates(listing);
    return locations.some(function (location) {
      const key = locationKey(location.name || location.postalCode || "");
      if (!key || !selectedLocationKeys.has(key)) {
        return false;
      }
      return locationAliases(location).some(function (alias) {
        return candidates.some(function (candidate) {
          return candidate === alias || candidate.indexOf(alias) !== -1;
        });
      });
    });
  }

  function listingPassesFilters(listing, maxPrice) {
    return listingIsWithinPrice(listing, maxPrice)
      && listingPassesOptionFilter(listing)
      && listingPassesLocationFilter(listing)
      && listingPassesNewFilter(listing);
  }

  function listingByUrl(payload) {
    return (Array.isArray(payload && payload.listings) ? payload.listings : []).reduce(function (acc, listing) {
      const key = listingUrlKey(listing.url);
      if (key) {
        acc[key] = listing;
      }
      return acc;
    }, {});
  }

  function listingByCardKey(payload) {
    return (Array.isArray(payload && payload.listings) ? payload.listings : []).reduce(function (acc, listing) {
      listingCardKeys(listing).forEach(function (key) {
        if (key) {
          acc[key] = listing;
        }
      });
      return acc;
    }, {});
  }

  function markerListing(marker, byUrl) {
    const key = listingUrlKey(marker && marker.url);
    return key && byUrl[key] ? byUrl[key] : marker;
  }

  function injectPriceFilter(payload, config) {
    latestPayload = payload;
    latestConfig = config || latestConfig;
    const bounds = priceBounds(payload, latestConfig);
    const configMax = configuredPriceMax(latestConfig);
    if (currentPriceMax == null || currentPriceConfigMax !== configMax) {
      currentPriceMax = storedPriceMax(bounds, latestConfig);
      currentPriceConfigMax = configMax;
    } else {
      currentPriceMax = clampPrice(currentPriceMax, bounds.min, bounds.max);
    }
    showOptionListings = storedShowOption();

    let panel = document.getElementById("priceFilterPanel");
    if (!panel) {
      panel = document.createElement("section");
      panel.id = "priceFilterPanel";
      panel.className = "price-filter-panel";
      panel.innerHTML = [
        "<div><div class='price-filter-title'>Prix max</div><div id='priceFilterCount' class='price-filter-count' aria-live='polite'></div></div>",
        "<input id='priceFilterRange' class='price-filter-range' type='range' step='5000' aria-label='Prix maximum'>",
        "<div class='price-filter-inputs'><input id='priceFilterInput' type='number' inputmode='numeric' step='1000' aria-label='Prix maximum' placeholder='Prix max'><button id='priceFilterReset' type='button'>Réinit.</button><button id='reportRebuildButton' type='button'>Recalculer</button></div>",
        "<label class='filter-toggle'><input id='optionFilterToggle' type='checkbox'> Inclure sous option</label>",
        "<div id='sourceFilterCount' class='filter-source-counts' aria-live='polite'></div>",
        "<div id='reportRebuildStatus' class='filter-refresh-status' aria-live='polite'></div>"
      ].join("");
      const note = document.querySelector(".note");
      const main = document.querySelector("main");
      if (note && note.parentNode) {
        note.parentNode.insertBefore(panel, note.nextSibling);
      } else if (main) {
        main.insertBefore(panel, main.firstChild);
      } else {
        document.body.insertBefore(panel, document.body.firstChild);
      }
    }

    const range = document.getElementById("priceFilterRange");
    const input = document.getElementById("priceFilterInput");
    const reset = document.getElementById("priceFilterReset");
    const rebuild = document.getElementById("reportRebuildButton");
    const optionToggle = document.getElementById("optionFilterToggle");
    if (!range || !input || !reset || !rebuild || !optionToggle) {
      return;
    }

    range.min = String(bounds.min);
    range.max = String(bounds.max);
    range.value = String(currentPriceMax);
    input.min = String(bounds.min);
    input.max = String(bounds.max);
    input.value = String(currentPriceMax);
    optionToggle.checked = showOptionListings;

    function setPrice(value) {
      // The handlers survive a change of search mode. Read the updated limits.
      currentPriceMax = clampPrice(value, Number(range.min), Number(range.max));
      currentPriceConfigMax = configuredPriceMax(latestConfig);
      range.value = String(currentPriceMax);
      input.value = String(currentPriceMax);
      saveStoredPriceMax(currentPriceMax, latestConfig);
      applyPriceFilter();
    }

    if (!range.dataset.priceFilterBound) {
      range.dataset.priceFilterBound = "1";
      range.addEventListener("input", function () {
        setPrice(range.value);
      });
    }
    if (!input.dataset.priceFilterBound) {
      input.dataset.priceFilterBound = "1";
      input.addEventListener("change", function () {
        setPrice(input.value);
      });
      input.addEventListener("keydown", function (event) {
        if (event.key === "Enter") {
          setPrice(input.value);
          input.blur();
        }
      });
    }
    if (!reset.dataset.priceFilterBound) {
      reset.dataset.priceFilterBound = "1";
      reset.addEventListener("click", function () {
        setPrice(configuredPriceMax(latestConfig));
      });
    }
    if (!rebuild.dataset.priceFilterBound) {
      rebuild.dataset.priceFilterBound = "1";
      rebuild.addEventListener("click", function () {
        refreshReportData(true);
      });
    }
    if (!optionToggle.dataset.priceFilterBound) {
      optionToggle.dataset.priceFilterBound = "1";
      optionToggle.addEventListener("change", function () {
        showOptionListings = optionToggle.checked;
        try {
          localStorage.setItem(SHOW_OPTION_KEY, showOptionListings ? "1" : "0");
        } catch (error) {
        }
        applyPriceFilter();
      });
    }
  }

  function applyPriceFilter() {
    const payload = latestPayload || {};
    const listings = Array.isArray(payload.listings) ? payload.listings : [];
    const bounds = priceBounds(payload, latestConfig);
    const maxPrice = clampPrice(currentPriceMax || configuredPriceMax(latestConfig), bounds.min, bounds.max);
    const byCardKey = listingByCardKey(payload);
    const byUrl = listingByUrl(payload);
    const visibleKeys = new Set();
    const visibleSources = emptySourceCounts();
    let optionHiddenCount = 0;
    let visibleCount = 0;

    listings.forEach(function (listing) {
      if (!listingPassesFilters(listing, maxPrice)) {
        if (!showOptionListings && listingIsUnderOption(listing) && listingIsWithinPrice(listing, maxPrice) && listingPassesLocationFilter(listing) && listingPassesNewFilter(listing)) {
          optionHiddenCount += 1;
        }
        return;
      }
      visibleCount += 1;
      incrementSourceCount(visibleSources, listing.source);
      listingCardKeys(listing).forEach(function (key) {
        visibleKeys.add(key);
      });
    });

    document.querySelectorAll(".listing-card").forEach(function (card) {
      const id = String(card.id || "");
      const bare = id.replace(/^listing-other-/, "").replace(/^listing-/, "");
      const listing = byCardKey[id] || byCardKey[bare] || byCardKey["listing-" + bare] || byCardKey["listing-other-" + bare] || null;
      const visible = visibleKeys.has(id) || visibleKeys.has(bare);
      card.hidden = !visible;
      if (listing) {
        card.classList.toggle("is-under-option", listingIsUnderOption(listing));
        card.classList.toggle("is-new-listing", listingIsNew(listing));
      }
    });

    if (renderedMapMarkers.length) {
      renderedMapMarkers.forEach(function (entry) {
        const visible = listingPassesFilters(entry.listing, maxPrice);
        if (entry.marker && typeof entry.marker.setIcon === "function") {
          const updatedIcon = sourceMarkerIcon(entry.listing);
          if (updatedIcon) {
            entry.marker.setIcon(updatedIcon);
          }
        }
        if (entry.marker && typeof entry.marker.getElement === "function") {
          const icon = entry.marker.getElement();
          if (icon) {
            icon.style.display = visible ? "" : "none";
            icon.setAttribute("aria-hidden", visible ? "false" : "true");
          }
        }
      });
    } else {
      const markerSource = Array.isArray(window.listingMarkers) ? window.listingMarkers : [];
      const markerIcons = document.querySelectorAll(".leaflet-marker-icon.source-map-marker");
      markerIcons.forEach(function (icon, index) {
        const listing = markerListing(markerSource[index], byUrl);
        const visible = listingPassesFilters(listing, maxPrice);
        icon.style.display = visible ? "" : "none";
        icon.setAttribute("aria-hidden", visible ? "false" : "true");
      });
    }

    const count = document.getElementById("priceFilterCount");
    if (count) {
      count.textContent = visibleCount + " / " + listings.length + " annonces sous " + formatPrice(maxPrice);
    }
    const sourceCount = document.getElementById("sourceFilterCount");
    if (sourceCount) {
      sourceCount.textContent = "Visibles: " + sourceCountSummary(visibleSources) + (optionHiddenCount ? " · sous option masquees: " + optionHiddenCount : "");
    }
    updateLocationFilterUi();
    updateNewListingControls();
    refreshNewListingUi(payload);
    updatePrivateSourceLinks();
    window.veilleImmoPriceFilterState = {
      maxPrice: maxPrice,
      showOptionListings: showOptionListings,
      showNewListingsOnly: showNewListingsOnly,
      newListingCount: newListingIds.size,
      selectedLocations: Array.from(selectedLocationKeys || []),
      visibleCount: visibleCount,
      totalCount: listings.length,
      sourceCounts: visibleSources,
      optionHiddenCount: optionHiddenCount
    };
    refreshFavoriteUi();
  }

  function sourceCounts(listings) {
    return listings.reduce(function (acc, listing) {
      const source = String(listing.source || "Source inconnue");
      acc[source] = (acc[source] || 0) + 1;
      return acc;
    }, {});
  }

  function sourceKind(source) {
    const value = String(source || "").toLowerCase();
    if (value.indexOf("immoweb") !== -1) return "immoweb";
    if (value.indexOf("immovlan") !== -1) return "immovlan";
    if (value.indexOf("zimmo") !== -1) return "zimmo";
    if (value.indexOf("2ememain") !== -1 || value.indexOf("particulier") !== -1) return "p2p";
    return "agency";
  }

  function sourceLabel(source) {
    const kind = sourceKind(source);
    if (kind === "immoweb") return "Immoweb";
    if (kind === "immovlan") return "Immovlan";
    if (kind === "zimmo") return "Zimmo";
    if (kind === "p2p") return String(source || "").toLowerCase().indexOf("2ememain") !== -1 ? "2ememain" : "Particulier";
    return "Agence locale";
  }

  function emptySourceCounts() {
    return { immoweb: 0, immovlan: 0, zimmo: 0, agency: 0, p2p: 0 };
  }

  function incrementSourceCount(counts, source) {
    const kind = sourceKind(source);
    counts[kind] = (counts[kind] || 0) + 1;
  }

  function sourceCountSummary(counts) {
    return [
      sourceCountDisplay(counts, "immoweb", "Immoweb"),
      sourceCountDisplay(counts, "immovlan", "Immovlan"),
      sourceCountDisplay(counts, "zimmo", "Zimmo"),
      sourceCountDisplay(counts, "agency", "Agences"),
      sourceCountDisplay(counts, "p2p", "Particulier")
    ].join(" · ");
  }

  function sourceCountDisplay(counts, kind, label) {
    const count = counts[kind] || 0;
    if (count > 0) {
      return label + " " + count;
    }
    const reason = sourceZeroReason(kind);
    return label + (reason ? " " + reason : " 0");
  }

  function sourceZeroReason(kind) {
    if (Array.isArray(latestPayload && latestPayload.listings)
        && latestPayload.listings.some(function (item) { return sourceKind(item.source) === kind; })) {
      return "0 visible";
    }
    const diagnostics = Array.isArray(latestPayload && latestPayload.sourceDiagnostics)
      ? latestPayload.sourceDiagnostics
      : [];
    const related = diagnostics.filter(function (item) {
      const source = String(item && item.source || "").toLowerCase();
      if (kind === "zimmo") return source.indexOf("zimmo") !== -1;
      if (kind === "p2p") return source.indexOf("2ememain") !== -1 || source.indexOf("particulier") !== -1;
      if (kind === "immovlan") return source.indexOf("immovlan") !== -1 || source.indexOf("vlan") !== -1;
      if (kind === "agency") return source.indexOf("agence") !== -1 || source.indexOf("agency") !== -1;
      return false;
    });
    if (!related.length) {
      return "";
    }
    const text = related.map(function (item) {
      return [item.status, item.message].join(" ");
    }).join(" ").toLowerCase();
    if (/apify_token absent/.test(text)) return "inactif";
    if (related.some(function (item) { return /site lu|recherche ok/i.test(item.status); })
        && related.some(function (item) { return /bloque|indisponible|illisible|erreur detail/i.test(item.status); })) {
      return "collecte partielle";
    }
    if (/blocage|bloque|un instant|captcha|challenge/.test(text)) {
      return "bloque";
    }
    if (/candidat|filtre|ignore|superieur|prix absent|commune cible/.test(text)) {
      return "candidats filtres";
    }
    if (/recherche.*ok|recherche navigateur ok/.test(text)) {
      return "recherche OK";
    }
    return "diagnostic";
  }

  function renderOptionBadge(listing) {
    return listingIsUnderOption(listing) ? "<span class='option-badge'>Sous option</span>" : "";
  }

  function renderSourceBadge(source, listing) {
    const kind = sourceKind(source);
    return "<div class='source-badge-row'><span class='source-badge source-badge-" + kind + "'>" + escapeHtml(sourceLabel(source)) + "</span>" + renderOptionBadge(listing) + "</div>";
  }

  function favoriteButtonHtml(listing) {
    const id = listingFavoriteId(listing);
    if (!id) {
      return "";
    }
    const active = favoriteListingIds.has(id);
    return "<button type='button' class='favorite-toggle-button" + (active ? " is-active" : "") + "' data-favorite-id='" + escapeHtml(id) + "' aria-pressed='" + (active ? "true" : "false") + "' aria-label='" + (active ? "Retirer des favoris" : "Ajouter aux favoris") + "' title='" + (active ? "Retirer des favoris" : "Ajouter aux favoris") + "'>" + (active ? "&#9829;" : "&#9825;") + "</button>";
  }

  function listingThumbnailHtml(listing) {
    const first = dedupePhotoUrls(listing || {})[0];
    if (!first) {
      return "<div class='map-popup-thumb'>Photo</div>";
    }
    return "<img class='map-popup-thumb' loading='lazy' src='" + escapeHtml(first) + "' alt='Miniature annonce'>";
  }

  function sourceMarkerIcon(input) {
    if (!window.L) {
      return null;
    }
    const source = input && input.source ? input.source : input;
    const kind = sourceKind(source);
    const favorite = input && typeof input === "object" && listingIsFavorite(input);
    const isNew = input && typeof input === "object" && listingIsNew(input);
    return window.L.divIcon({
      className: "source-map-icon-wrap source-map-marker" + (isNew ? " source-map-marker-new" : ""),
      html: isNew
        ? "<span class='source-map-star source-map-star-" + kind + "' aria-hidden='true'>&#9733;</span>"
        : (favorite ? "<span class='source-map-heart source-map-heart-" + kind + "' aria-hidden='true'>&#9829;</span>" : "<span class='source-map-pin source-map-pin-" + kind + "'></span>"),
      iconSize: favorite || isNew ? [26, 26] : [24, 24],
      iconAnchor: isNew ? [13, 24] : (favorite ? [13, 21] : [12, 24]),
      popupAnchor: [0, -22]
    });
  }

  function updateFavoriteMarkerIcons() {
    if (!renderedMapMarkers.length) {
      return;
    }
    renderedMapMarkers.forEach(function (entry) {
      if (entry.marker && typeof entry.marker.setIcon === "function") {
        const icon = sourceMarkerIcon(entry.listing);
        if (icon) {
          entry.marker.setIcon(icon);
        }
      }
    });
  }

  function refreshFavoriteUi() {
    document.querySelectorAll(".favorite-toggle-button[data-favorite-id]").forEach(function (button) {
      const active = favoriteListingIds.has(button.dataset.favoriteId);
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
      button.setAttribute("aria-label", active ? "Retirer des favoris" : "Ajouter aux favoris");
      button.title = active ? "Retirer des favoris" : "Ajouter aux favoris";
      button.innerHTML = active ? "&#9829;" : "&#9825;";
    });
    updateFavoriteMarkerIcons();
    window.veilleImmoFavorites = Array.from(favoriteListingIds);
  }

  function listingDetailsHtml(listing) {
    const details = [];
    if (listing && listing.locality) {
      details.push("<span><strong>Commune</strong> " + escapeHtml(listing.locality) + "</span>");
    }
    if (listing && listing.requestedLocation) {
      details.push("<span><strong>Recherche</strong> " + escapeHtml(listing.requestedLocation) + "</span>");
    }
    const bedrooms = Number(listing && listing.bedrooms || 0);
    const surface = Number(listing && listing.surfaceM2 || 0);
    details.push("<span><strong>Ch.</strong> " + (bedrooms > 0 ? escapeHtml(listing.bedrooms) : "non publie") + "</span>");
    details.push("<span><strong>Surface</strong> " + (surface > 0 ? escapeHtml(listing.surfaceM2) + " m2" : "non publiee") + "</span>");
    return details.length ? "<div class='map-popup-details'>" + details.join(" · ") + "</div>" : "";
  }

  function listingContactHtml(listing) {
    const pieces = [];
    const name = listing && (listing.agentName || listing.contact || listing.agent);
    const phone = listing && (listing.agentPhone || listing.phone);
    const email = listing && listing.agentEmail;
    if (name) {
      pieces.push(escapeHtml(name));
    }
    if (phone) {
      pieces.push("<a href='tel:" + escapeHtml(phone) + "'>" + escapeHtml(phone) + "</a>");
    }
    if (email) {
      pieces.push("<a href='mailto:" + escapeHtml(email) + "'>" + escapeHtml(email) + "</a>");
    }
    return "<div class='map-popup-contact'><strong>Contact</strong> " + (pieces.length ? pieces.join(" · ") : "non publie") + "</div>";
  }

  function haversineKm(aLat, aLon, bLat, bLon) {
    const earthKm = 6371;
    const toRad = Math.PI / 180;
    const dLat = (bLat - aLat) * toRad;
    const dLon = (bLon - aLon) * toRad;
    const lat1 = aLat * toRad;
    const lat2 = bLat * toRad;
    const h = Math.sin(dLat / 2) * Math.sin(dLat / 2)
      + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return earthKm * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }

  function routeDurationText(minutes) {
    const value = Math.max(1, Math.round(minutes));
    if (value < 60) {
      return value + " min";
    }
    const hours = Math.floor(value / 60);
    const rest = value % 60;
    return rest ? hours + " h " + rest + " min" : hours + " h";
  }

  function osmBikeRouteUrl(origin, dest) {
    return "https://www.openstreetmap.org/directions?engine=fossgis_osrm_bike&route="
      + encodeURIComponent(origin.lat + "," + origin.lon + ";" + dest.lat + "," + dest.lon);
  }

  function transitRouteUrl(origin, dest) {
    return "https://www.google.com/maps/dir/?api=1&travelmode=transit&origin="
      + encodeURIComponent(origin.lat + "," + origin.lon)
      + "&destination=" + encodeURIComponent(dest.lat + "," + dest.lon);
  }

  function transitOperatorKind(tags) {
    const text = [
      tags && tags.operator,
      tags && tags.network,
      tags && tags.route,
      tags && tags.name,
      tags && tags.ref
    ].join(" ").toLowerCase();
    if (/sncb|nmbs|train|rail/.test(text)) {
      return "train";
    }
    if (/stib|mivb|subway|metro|tram/.test(text)) {
      return "stib";
    }
    if (/de\s*lijn|delijn/.test(text)) {
      return "delijn";
    }
    if (/\btec\b|otw/.test(text)) {
      return "tec";
    }
    if (/walk|marche/.test(text)) {
      return "walk";
    }
    return "other";
  }

  function transitOperatorLabel(kind) {
    return {
      train: "Train SNCB",
      stib: "STIB",
      delijn: "De Lijn",
      tec: "TEC",
      walk: "Marche",
      other: "Autre TC"
    }[kind] || "Autre TC";
  }

  function transitOperatorColor(kind) {
    return {
      train: "#111111",
      stib: "#2563eb",
      delijn: "#f2a900",
      tec: "#d71920",
      walk: "#16a34a",
      other: "#6b7280"
    }[kind] || "#6b7280";
  }

  function transitLegendHtml() {
    return [
      "<div class='map-popup-route-legend'>",
      "<span><i class='transit-swatch' style='background:#111111'></i>SNCB</span>",
      "<span><i class='transit-swatch' style='background:#2563eb'></i>STIB</span>",
      "<span><i class='transit-swatch' style='background:#f2a900'></i>De Lijn</span>",
      "<span><i class='transit-swatch' style='background:#d71920'></i>TEC</span>",
      "<span><i class='transit-swatch' style='background:#16a34a'></i>Marche</span>",
      "</div>"
    ].join("");
  }

  function routeOriginShortLabel(origin) {
    return origin && origin.key === "decoster" ? "Travail" : "Bourse";
  }

  // Only reuse an existing public transport leg to its actual alighting stop.
  function indexTransitStops() {
    transitStops.clear();
    nearbyRoutes.clear();
    const entries = Object.values(latestTransitRoutes.routes || {});
    ROUTE_REFERENCES.forEach(function (origin) {
      const stops = [];
      entries.forEach(function (entry) {
        const route = entry && entry[origin.key];
        if (!route || !route.available || !Array.isArray(route.connectors)) return;
        const stop = route.connectors[route.connectors.length - 1];
        if (!stop || stop.type !== "arrivee" || !Number.isFinite(stop.lat) || !Number.isFinite(stop.lon)) return;
        const parts = transitDisplayParts(route.parts);
        while (parts.length && parts[parts.length - 1].kind === "walk") parts.pop();
        if (!parts.length) return;
        const last = parts[parts.length - 1].points;
        const end = last[last.length - 1];
        if (!(haversineKm(end[0], end[1], stop.lat, stop.lon) <= 0.15)) return;
        let score = Number(route.stopCount) * 50 + Number(route.transfers) * 250;
        parts.forEach(function (part) {
          if (part.kind !== "walk") return;
          const a = part.points[0];
          const b = part.points[part.points.length - 1];
          score += 1000 * haversineKm(a[0], a[1], b[0], b[1]);
        });
        if (Number.isFinite(score)) stops.push({ stop, route, parts, score });
      });
      transitStops.set(origin.key, stops);
    });
  }

  function transitRouteForDestination(listingKey, originKey, dest) {
    const routes = latestTransitRoutes && latestTransitRoutes.routes;
    const byListing = listingKey && routes ? routes[listingKey] : null;
    const route = byListing && byListing[originKey];
    if (route && route.available && Array.isArray(route.parts) && route.parts.length) return route;
    const key = [originKey, dest.lat, dest.lon].join(":");
    if (nearbyRoutes.has(key)) return nearbyRoutes.get(key);
    let best = null;
    let bestScore = Infinity;
    (transitStops.get(originKey) || []).forEach(function (candidate) {
      const stop = candidate.stop;
      if (Math.abs(dest.lat - stop.lat) > 0.005 || Math.abs(dest.lon - stop.lon) > 0.007) return;
      const walk = 1000 * haversineKm(stop.lat, stop.lon, dest.lat, dest.lon);
      if (walk > 450 || candidate.score + walk >= bestScore) return;
      bestScore = candidate.score + walk;
      best = Object.assign({}, candidate.route, {
        nearbyMeters: Math.round(walk),
        parts: candidate.parts.concat({ kind: "walk", label: "Marche arrivee",
          points: [[stop.lat, stop.lon], [dest.lat, dest.lon]] })
      });
    });
    nearbyRoutes.set(key, best);
    return best;
  }

  function transitRouteTimeText(route) {
    const stopCount = Number(route && route.stopCount);
    if (Number.isFinite(stopCount) && stopCount > 0) {
      return "~" + Math.round(stopCount) + " arr.";
    }
    return "TC";
  }

  function routePopupHtml(listing) {
    const lat = Number(listing && listing.latitude);
    const lon = Number(listing && listing.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return "";
    }
    const dest = { lat: lat, lon: lon };
    const listingKey = listingTransitKey(listing);
    const rows = [];
    ROUTE_REFERENCES.forEach(function (origin) {
      const directKm = haversineKm(origin.lat, origin.lon, dest.lat, dest.lon);
      const bikeKm = directKm * 1.25;
      const bikeMinutes = (bikeKm / 25) * 60;
      const transitRoute = transitRouteForDestination(listingKey, origin.key, dest);
      const precision = /centre|centrum/i.test(listing.geoPrecision || "") ? " (centre de commune)" : "";
      const commonData = " data-origin-lat='" + escapeHtml(origin.lat) + "' data-origin-lon='" + escapeHtml(origin.lon) + "' data-dest-lat='" + escapeHtml(dest.lat) + "' data-dest-lon='" + escapeHtml(dest.lon) + "' data-origin-key='" + escapeHtml(origin.key) + "' data-listing-key='" + escapeHtml(listingKey) + "'";
      const shortLabel = routeOriginShortLabel(origin);
      rows.push(
        "<label class='route-compact-toggle' title='Velo " + escapeHtml(shortLabel) + "'>"
        + "<input type='checkbox' class='route-preview-toggle' data-route-mode='bike' data-route-id='bike-" + escapeHtml(origin.key) + "'" + commonData + ">"
        + "<span class='route-compact-icon' aria-hidden='true'>&#128690;</span>"
        + "<span class='route-compact-label'>" + escapeHtml(shortLabel) + "</span>"
        + "<span class='route-compact-time'>~" + escapeHtml(routeDurationText(bikeMinutes)) + "</span>"
        + "</label>"
      );
      rows.push(
        (transitRoute
          ? "<label class='route-compact-toggle' title='TC " + shortLabel + " indicatif" + precision + "'>"
            + "<input type='checkbox' class='route-preview-toggle' data-route-mode='transit' data-route-id='transit-" + escapeHtml(origin.key) + "'" + commonData + " data-precision='" + precision + "'>"
          : "<a class='route-compact-toggle' target='_blank' rel='noopener noreferrer' href='" + escapeHtml(transitRouteUrl(origin, dest)) + "' title='Horaires Google Maps depuis " + shortLabel + precision + "'>")
        + "<span class='route-compact-icon' aria-hidden='true'>&#128646;</span>"
        + "<span class='route-compact-label'>" + escapeHtml(shortLabel) + "</span>"
        + "<span class='route-compact-time'>" + (transitRoute ? escapeHtml(transitRouteTimeText(transitRoute)) : "Maps &#8599;") + "</span>"
        + (transitRoute ? "</label>" : "</a>")
      );
    });
    return [
      "<div class='map-popup-routes'>",
      "<div class='map-popup-route-title'>Trajets</div>",
      "<div class='map-popup-route-grid'>",
      rows.join(""),
      "</div>",
      "</div>"
    ].join("");
  }

  function mapPopupHtml(listing) {
    const title = listing && listing.title ? listing.title : "Annonce";
    const source = listing && listing.source ? listing.source : "Source inconnue";
    const url = listing && listing.url ? listing.url : "#";
    return [
      "<div class='map-popup'>",
      "<div class='map-popup-head'>",
      listingThumbnailHtml(listing),
      "<div class='map-popup-title-wrap'>",
      "<div class='map-popup-source-row'><span class='map-popup-source'>" + escapeHtml(sourceLabel(source)) + "</span>" + (listingIsNew(listing) ? "<span class='map-popup-new'>Nouveau</span>" : "") + "</div>",
      "<div class='map-popup-title'>" + escapeHtml(title) + "</div>",
      "<div class='map-popup-price'>" + escapeHtml(formatPrice(listing && listing.price)) + "</div>",
      "</div>",
      favoriteButtonHtml(listing),
      "</div>",
      listingDetailsHtml(listing),
      listing && listing.address ? "<div class='map-popup-address'>" + escapeHtml(listing.address) + "</div>" : "",
      listingContactHtml(listing),
      routePopupHtml(listing),
      "<div class='map-popup-actions'><button type='button' class='external-link-button' data-external-url='" + escapeHtml(url) + "'>Ouvrir l'annonce</button></div>",
      "</div>"
    ].join("");
  }

  function refreshStaticMapPopups(payload) {
    renderedMapMarkers = [];
    if (!window.veilleImmoListingLayer || typeof window.veilleImmoListingLayer.eachLayer !== "function") {
      return;
    }
    const markerSource = Array.isArray(window.listingMarkers) ? window.listingMarkers : [];
    const byUrl = listingByUrl(payload);
    let index = 0;
    window.veilleImmoListingLayer.eachLayer(function (layer) {
      const listing = markerListing(markerSource[index], byUrl);
      if (layer && typeof layer.bindPopup === "function") {
        layer.bindPopup(mapPopupHtml(listing));
        if (typeof layer.setIcon === "function") {
          const icon = sourceMarkerIcon(listing);
          if (icon) {
            layer.setIcon(icon);
          }
        }
        renderedMapMarkers.push({ marker: layer, listing: listing });
      }
      index += 1;
    });
    window.veilleImmoRenderedMarkerLayers = renderedMapMarkers.map(function (entry) { return entry.marker; });
    window.veilleImmoRenderedMarkerListings = renderedMapMarkers.map(function (entry) { return entry.listing; });
  }

  function geocodedListings(payload) {
    return (Array.isArray(payload && payload.listings) ? payload.listings : []).filter(function (listing) {
      const lat = Number(listing.latitude);
      const lon = Number(listing.longitude);
      return Number.isFinite(lat) && Number.isFinite(lon);
    });
  }

  function syncMissingMapMarkers(payload) {
    if (!window.L || !window.veilleImmoMap) {
      return;
    }
    if (window.veilleImmoExtraSourceMarkers) {
      window.veilleImmoMap.removeLayer(window.veilleImmoExtraSourceMarkers);
    }
    const markerSource = Array.isArray(window.listingMarkers) ? window.listingMarkers : [];
    const existing = new Set(markerSource.map(function (marker) {
      return listingUrlKey(marker && marker.url);
    }).filter(Boolean));
    const missing = geocodedListings(payload).filter(function (listing) {
      const key = listingUrlKey(listing.url);
      return key && !existing.has(key);
    });
    if (!missing.length) {
      window.veilleImmoExtraSourceMarkers = null;
      return;
    }
    const layer = window.L.layerGroup().addTo(window.veilleImmoMap);
    missing.forEach(function (listing) {
      const icon = sourceMarkerIcon(listing);
      const marker = window.L.marker([Number(listing.latitude), Number(listing.longitude)], icon ? { icon: icon } : {}).addTo(layer);
      marker.bindPopup(mapPopupHtml(listing));
      renderedMapMarkers.push({ marker: marker, listing: listing });
    });
    window.veilleImmoExtraSourceMarkers = layer;
    window.veilleImmoRenderedMarkerLayers = renderedMapMarkers.map(function (entry) { return entry.marker; });
    window.veilleImmoRenderedMarkerListings = renderedMapMarkers.map(function (entry) { return entry.listing; });
  }

  function updateReportHeader(payload, config) {
    const meta = document.querySelector(".meta");
    if (!meta) {
      return;
    }
    const listings = Array.isArray(payload && payload.listings) ? payload.listings : [];
    const dateText = formatDate(payload && payload.generatedAt);
    const counts = sourceCountSummary(listings.reduce(function (acc, listing) {
      incrementSourceCount(acc, listing.source);
      return acc;
    }, emptySourceCounts()));
    const profile = configuredSearchMode(config || latestConfig);
    meta.textContent = profile.label + " à vendre jusqu'à " + formatPrice(configuredPriceMax(config || latestConfig)) + (dateText ? " - données du " + dateText : "") + " - " + listings.length + " annonce(s), " + counts + ".";
    const heading = document.querySelector("main h1") || document.querySelector("h1");
    if (heading) {
      heading.textContent = "Veille immobilière quotidienne — " + profile.label;
    }
  }

  function annotateSourceBadges(payload) {
    const listings = Array.isArray(payload && payload.listings) ? payload.listings : [];
    const byId = listings.reduce(function (acc, listing) {
      if (listing.id) {
        acc[String(listing.id)] = listing;
      }
      return acc;
    }, {});
    document.querySelectorAll(".listing-card[id^='listing-']").forEach(function (card) {
      const id = String(card.id || "").replace(/^listing-other-/, "").replace(/^listing-/, "");
      const listing = byId[id];
      if (!listing) {
        return;
      }
      const body = card.querySelector(".listing-body");
      if (body) {
        card.classList.toggle("is-under-option", listingIsUnderOption(listing));
        card.classList.toggle("is-new-listing", listingIsNew(listing));
        if (!card.querySelector(".source-badge-row")) {
          body.insertAdjacentHTML("afterbegin", renderSourceBadge(listing.source, listing));
        }
        if (listingIsNew(listing) && !card.querySelector(".new-badge-row")) {
          body.insertAdjacentHTML("afterbegin", renderNewListingBadge(listing));
        }
      }
    });
  }

  function syncSourceMapMarkers(payload) {
    if (!window.L || !window.veilleImmoMap) {
      if (typeof window.veilleImmoRenderMapFromPayload === "function") {
        window.veilleImmoRenderMapFromPayload(payload);
      }
      return;
    }
    if (window.veilleImmoExtraSourceMarkers) {
      window.veilleImmoMap.removeLayer(window.veilleImmoExtraSourceMarkers);
    }
    if (window.veilleImmoListingLayer && typeof window.veilleImmoMap.removeLayer === "function") {
      window.veilleImmoMap.removeLayer(window.veilleImmoListingLayer);
    }
    renderedMapMarkers = [];
    const layer = window.L.layerGroup().addTo(window.veilleImmoMap);
    const listings = geocodedListings(payload);
    listings.forEach(function (listing) {
      const lat = Number(listing.latitude);
      const lon = Number(listing.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return;
      }
      const icon = sourceMarkerIcon(listing);
      const marker = window.L.marker([lat, lon], icon ? { icon: icon } : {}).addTo(layer);
      marker.bindPopup(mapPopupHtml(listing));
      renderedMapMarkers.push({ marker: marker, listing: listing });
    });
    window.veilleImmoExtraSourceMarkers = layer;
    window.veilleImmoMapDataDriven = true;
    window.veilleImmoRenderedMarkerLayers = renderedMapMarkers.map(function (entry) { return entry.marker; });
    window.veilleImmoRenderedMarkerListings = renderedMapMarkers.map(function (entry) { return entry.listing; });
  }

  function locationBoundaryStyle(active, hovered) {
    return {
      pane: "locationBoundaryPane",
      color: hovered ? "#093f5d" : (active ? "#0b5c86" : "#6c7a83"),
      weight: hovered ? 3 : (active ? 2 : 1),
      opacity: hovered ? 0.95 : (active ? 0.72 : 0.28),
      fillColor: "#0b5c86",
      fillOpacity: hovered ? (active ? 0.3 : 0.12) : (active ? 0.22 : 0.03),
      className: "location-boundary-path"
    };
  }

  function ensureLocationBoundaryPane() {
    if (!window.L || !window.veilleImmoMap) {
      return;
    }
    if (!window.veilleImmoMap.getPane("locationBoundaryPane")) {
      window.veilleImmoMap.createPane("locationBoundaryPane");
    }
    const pane = window.veilleImmoMap.getPane("locationBoundaryPane");
    if (pane) {
      pane.style.zIndex = "420";
      pane.style.pointerEvents = "auto";
    }
  }

  function eventTargetIsInteractiveMapUi(target) {
    if (!target || typeof target.closest !== "function") {
      return false;
    }
    return Boolean(target.closest(".leaflet-marker-icon,.leaflet-popup,.leaflet-control,.route-preview-line,.route-preview-halo,.route-stop-connector,.route-stop-tooltip,button,a,input,label"));
  }

  function locationKeyAtLatLng(latlng) {
    if (!latlng) {
      return "";
    }
    const lon = Number(latlng.lng);
    const lat = Number(latlng.lat);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
      return "";
    }
    const allowedKeys = configuredLocationKeySet(latestConfig);
    const features = latestLocationBoundaries && Array.isArray(latestLocationBoundaries.features)
      ? latestLocationBoundaries.features
      : [];
    for (let index = 0; index < features.length; index += 1) {
      const key = locationBoundaryKey(features[index]);
      if (key && allowedKeys.has(key) && pointInFeature(lon, lat, features[index])) {
        return key;
      }
    }
    return "";
  }

  function bindLocationMapClickFallback() {
    if (!window.veilleImmoMap || window.veilleImmoLocationMapClickFallbackBound) {
      return;
    }
    window.veilleImmoLocationMapClickFallbackBound = true;
    window.veilleImmoMap.on("click", function (event) {
      if (event && event.originalEvent && event.originalEvent.veilleImmoBoundaryHandled) {
        return;
      }
      if (eventTargetIsInteractiveMapUi(event && event.originalEvent && event.originalEvent.target)) {
        return;
      }
      const key = locationKeyAtLatLng(event && event.latlng);
      if (!key) {
        return;
      }
      toggleSelectedLocation(key);
      window.veilleImmoLastLocationMapFallback = {
        key: key,
        selected: selectedLocationKeys ? selectedLocationKeys.has(key) : false,
        at: Date.now()
      };
    });
  }

  function locationBoundaryKey(feature) {
    const props = feature && feature.properties ? feature.properties : {};
    return locationKey(props.key || props.name || props.postalCode || "");
  }

  function configuredLocationKeySet(config) {
    const keys = new Set();
    configLocations(config).forEach(function (location) {
      const key = locationKey(location.name || location.postalCode || "");
      if (key) {
        keys.add(key);
      }
    });
    return keys;
  }

  function setSelectedLocations(keys) {
    selectedLocationKeys = new Set(keys);
    saveSelectedLocations();
    updateLocationFilterUi();
    updateLocationDistanceUi();
    applyPriceFilter();
  }

  function toggleSelectedLocation(key) {
    if (currentLocationDistanceKm == null) {
      currentLocationDistanceKm = storedLocationDistanceKm();
    }
    if (!selectedLocationKeys) {
      if (latestLocationDistances && latestLocationDistances.distances) {
        selectedLocationKeys = new Set(locationKeysWithinDistanceKm(currentLocationDistanceKm, latestConfig));
        saveLocationDistanceKm(currentLocationDistanceKm);
        saveSelectedLocations();
      } else {
        selectedLocationKeys = selectedLocationsFromStorage(latestConfig);
      }
    }
    if (selectedLocationKeys.has(key)) {
      selectedLocationKeys.delete(key);
    } else {
      selectedLocationKeys.add(key);
    }
    saveSelectedLocations();
    updateLocationFilterUi();
    applyPriceFilter();
  }

  function renderLocationChips(locations) {
    const list = document.getElementById("locationChipList");
    if (!list) {
      return;
    }
    list.innerHTML = locations.map(function (location) {
      const key = locationKey(location.name || location.postalCode || "");
      return "<button type='button' class='location-chip' data-location-key='" + escapeHtml(key) + "' aria-pressed='true'>" + escapeHtml(location.name || location.postalCode || "") + "</button>";
    }).join("");
  }

  function injectLocationFilter(config) {
    latestConfig = config || latestConfig;
    const locations = configLocations(latestConfig);
    if (!locations.length) {
      return;
    }
    if (!selectedLocationKeys) {
      selectedLocationKeys = selectedLocationsFromStorage(latestConfig);
    }

    let panel = document.getElementById("locationFilterPanel");
    if (!panel) {
      panel = document.createElement("section");
      panel.id = "locationFilterPanel";
      panel.className = "location-filter-panel";
      panel.innerHTML = [
        "<div class='location-filter-head'>",
        "<div><span class='location-filter-title'>Communes incluses</span><span id='locationFilterCount' class='location-filter-count'></span></div>",
        "<div class='location-distance-filter'>",
        "<label for='locationDistanceSlider'>Distance max depuis Bruxelles-Capitale</label>",
        "<input id='locationDistanceSlider' type='range' min='0' max='" + MAX_LOCATION_DISTANCE_KM + "' step='1' value='" + DEFAULT_LOCATION_DISTANCE_KM + "'>",
        "<span id='locationDistanceValue' class='location-distance-value'>" + DEFAULT_LOCATION_DISTANCE_KM + " km</span>",
        "</div>",
        "<div class='location-filter-actions'><button id='locationSelectAll' type='button'>Tout cocher</button><button id='locationSelectNone' type='button'>Tout décocher</button></div>",
        "</div>",
        "<div id='locationChipList' class='location-chip-list'></div>"
      ].join("");
      const map = document.getElementById("map");
      const anchor = map ? map.closest("section") : null;
      if (anchor && anchor.parentNode) {
        anchor.parentNode.insertBefore(panel, anchor.nextSibling);
      } else {
        const pricePanel = document.getElementById("priceFilterPanel");
        if (pricePanel && pricePanel.parentNode) {
          pricePanel.parentNode.insertBefore(panel, pricePanel.nextSibling);
        }
      }
    }

    renderLocationChips(locations);
    if (!panel.dataset.locationFilterBound) {
      panel.dataset.locationFilterBound = "1";
      panel.addEventListener("click", function (event) {
        const chip = event.target.closest("[data-location-key]");
        if (chip) {
          toggleSelectedLocation(chip.dataset.locationKey);
          return;
        }
        if (event.target.id === "locationSelectAll") {
          setSelectedLocations(defaultLocationKeys(latestConfig));
        }
        if (event.target.id === "locationSelectNone") {
          setSelectedLocations([]);
        }
      });
      panel.addEventListener("input", function (event) {
        if (event.target.id === "locationDistanceSlider") {
          setLocationDistanceKm(event.target.value);
        }
      });
      panel.addEventListener("change", function (event) {
        if (event.target.id === "locationDistanceSlider") {
          setLocationDistanceKm(event.target.value);
        }
      });
    }
    syncLocationMapBoundaries(latestConfig);
    updateLocationFilterUi();
    updateLocationDistanceUi();
    const newListingPanel = document.getElementById("newListingFilterPanel");
    const locationFilterHead = panel.querySelector(".location-filter-head");
    if (newListingPanel && locationFilterHead && newListingPanel.parentNode !== locationFilterHead) {
      locationFilterHead.appendChild(newListingPanel);
    }
  }

  function updateLocationFilterUi() {
    const locations = configLocations(latestConfig);
    if (!locations.length || !selectedLocationKeys) {
      return;
    }
    const selectedCount = selectedLocationKeys.size;
    const count = document.getElementById("locationFilterCount");
    if (count) {
      count.textContent = selectedCount + " / " + locations.length;
    }
    document.querySelectorAll("[data-location-key]").forEach(function (node) {
      const active = selectedLocationKeys.has(node.dataset.locationKey);
      node.classList.toggle("is-active", active);
      node.setAttribute("aria-pressed", active ? "true" : "false");
    });
    Object.keys(locationBoundariesByKey).forEach(function (key) {
      const boundary = locationBoundariesByKey[key];
      if (boundary && typeof boundary.setStyle === "function") {
        boundary.setStyle(locationBoundaryStyle(selectedLocationKeys.has(key), false));
      }
    });
  }

  function syncLocationMapBoundaries(config) {
    if (!window.L || !window.veilleImmoMap) {
      return;
    }
    const locations = configLocations(config);
    if (!locations.length) {
      return;
    }
    if (locationBoundaryLayer) {
      window.veilleImmoMap.removeLayer(locationBoundaryLayer);
    }
    locationBoundariesByKey = {};
    ensureLocationBoundaryPane();
    const allowedKeys = configuredLocationKeySet(config);
    const boundaryFeatures = latestLocationBoundaries && Array.isArray(latestLocationBoundaries.features)
      ? latestLocationBoundaries.features.filter(function (feature) {
        return allowedKeys.has(locationBoundaryKey(feature));
      })
      : [];
    if (!boundaryFeatures.length) {
      window.veilleImmoLocationBoundaryLayer = null;
      window.veilleImmoLocationBoundariesByKey = {};
      return;
    }
    locationBoundaryLayer = window.L.geoJSON({
      type: "FeatureCollection",
      features: boundaryFeatures
    }, {
      pane: "locationBoundaryPane",
      style: function (feature) {
        const key = locationBoundaryKey(feature);
        return locationBoundaryStyle(!selectedLocationKeys || selectedLocationKeys.has(key), false);
      },
      bubblingMouseEvents: false,
      onEachFeature: function (feature, layer) {
        const key = locationBoundaryKey(feature);
        const props = feature && feature.properties ? feature.properties : {};
        if (!key) {
          return;
        }
        locationBoundariesByKey[key] = layer;
        layer.bindTooltip(props.name || key, { direction: "top", sticky: true });
        layer.on("mouseover", function () {
          layer.setStyle(locationBoundaryStyle(!selectedLocationKeys || selectedLocationKeys.has(key), true));
          if (typeof layer.bringToFront === "function") {
            layer.bringToFront();
          }
        });
        layer.on("mouseout", function () {
          layer.setStyle(locationBoundaryStyle(!selectedLocationKeys || selectedLocationKeys.has(key), false));
          if (locationBoundaryLayer && typeof locationBoundaryLayer.bringToBack === "function") {
            locationBoundaryLayer.bringToBack();
          }
        });
        layer.on("click", function (event) {
          if (window.L && window.L.DomEvent && event && event.originalEvent) {
            event.originalEvent.veilleImmoBoundaryHandled = true;
            window.L.DomEvent.stopPropagation(event.originalEvent);
          }
          if (layer.closeTooltip) {
            layer.closeTooltip();
          }
          toggleSelectedLocation(key);
        });
      }
    }).addTo(window.veilleImmoMap);
    if (typeof locationBoundaryLayer.bringToBack === "function") {
      locationBoundaryLayer.bringToBack();
    }
    bindLocationMapClickFallback();
    window.veilleImmoLocationBoundaryLayer = locationBoundaryLayer;
    window.veilleImmoLocationBoundariesByKey = locationBoundariesByKey;
    window.veilleImmoLocationBoundaryKeys = Object.keys(locationBoundariesByKey);
  }

  function mapEnhancementsReady() {
    return Boolean(window.L && window.veilleImmoMap && latestPayload && latestConfig);
  }

  function applyMapEnhancements(reason) {
    if (!mapEnhancementsReady()) {
      return false;
    }
    if (window.veilleImmoMap && typeof window.veilleImmoMap.invalidateSize === "function") {
      window.veilleImmoMap.invalidateSize();
    }
    if (!renderedMapMarkers.length) {
      syncSourceMapMarkers(latestPayload);
    }
    syncLocationMapBoundaries(latestConfig);
    bindLocationMapClickFallback();
    installRoutePreviewHandlers();
    applyPriceFilter();
    window.veilleImmoMapEnhancementState = {
      ready: true,
      reason: reason || "direct",
      boundaries: window.veilleImmoLocationBoundaryKeys ? window.veilleImmoLocationBoundaryKeys.length : 0,
      markers: window.veilleImmoRenderedMarkerLayers ? window.veilleImmoRenderedMarkerLayers.length : 0,
      at: Date.now()
    };
    return true;
  }

  function scheduleMapEnhancements(reason) {
    if (applyMapEnhancements(reason)) {
      pendingMapEnhancementAttempts = 0;
      return;
    }
    if (pendingMapEnhancementTimer) {
      return;
    }
    pendingMapEnhancementTimer = window.setTimeout(function retryMapEnhancements() {
      pendingMapEnhancementTimer = null;
      pendingMapEnhancementAttempts += 1;
      if (applyMapEnhancements(reason || "retry")) {
        pendingMapEnhancementAttempts = 0;
        return;
      }
      if (pendingMapEnhancementAttempts < 40) {
        pendingMapEnhancementTimer = window.setTimeout(retryMapEnhancements, 250);
      } else {
        window.veilleImmoMapEnhancementState = {
          ready: false,
          reason: reason || "retry-timeout",
          attempts: pendingMapEnhancementAttempts,
          at: Date.now()
        };
      }
    }, 250);
  }

  function ensureRoutePreviewLayer() {
    if (!window.L || !window.veilleImmoMap) {
      return null;
    }
    ensureRoutePreviewPane();
    if (!routePreviewLayer) {
      routePreviewLayer = window.L.layerGroup().addTo(window.veilleImmoMap);
      window.veilleImmoRoutePreviewLayer = routePreviewLayer;
    }
    return routePreviewLayer;
  }

  function ensureRoutePreviewPane() {
    if (!window.veilleImmoMap || typeof window.veilleImmoMap.getPane !== "function") {
      return null;
    }
    let pane = window.veilleImmoMap.getPane("routePreviewPane");
    if (!pane && typeof window.veilleImmoMap.createPane === "function") {
      pane = window.veilleImmoMap.createPane("routePreviewPane");
    }
    if (pane) {
      pane.style.zIndex = "660";
      pane.style.pointerEvents = "auto";
    }
    return pane;
  }

  function ensureRoutePreviewStatusControl() {
    if (!window.L || !window.veilleImmoMap) {
      return null;
    }
    if (!routePreviewStatusControl) {
      routePreviewStatusControl = window.L.control({ position: "topright" });
      routePreviewStatusControl.onAdd = function () {
        routePreviewStatusElement = window.L.DomUtil.create("div", "route-preview-status");
        routePreviewStatusElement.style.display = "none";
        if (window.L.DomEvent) {
          window.L.DomEvent.disableClickPropagation(routePreviewStatusElement);
          window.L.DomEvent.disableScrollPropagation(routePreviewStatusElement);
        }
        return routePreviewStatusElement;
      };
      routePreviewStatusControl.addTo(window.veilleImmoMap);
    }
    return routePreviewStatusElement;
  }

  function hideRoutePreviewStatus() {
    if (routePreviewStatusElement) {
      routePreviewStatusElement.style.display = "none";
      routePreviewStatusElement.innerHTML = "";
    }
  }

  function transitRouteOperators(route) {
    const operators = [];
    transitDisplayParts(route && route.parts).forEach(function (part) {
      if (part.kind === "walk") {
        return;
      }
      const label = transitOperatorLabel(part.kind);
      if (operators.indexOf(label) === -1) {
        operators.push(label);
      }
    });
    return operators;
  }

  function showTransitRouteStatus(input, route) {
    const element = ensureRoutePreviewStatusControl();
    if (!element || !route) {
      return;
    }
    const originLabel = routeOriginShortLabel({ key: input && input.dataset ? input.dataset.originKey : "" });
    const operators = transitRouteOperators(route);
    const planner = transitRouteUrl({ lat: input.dataset.originLat, lon: input.dataset.originLon },
      { lat: input.dataset.destLat, lon: input.dataset.destLon });
    const stopCount = Number(route.stopCount);
    const transfers = Number(route.transfers);
    element.innerHTML = [
      "<button type='button' class='route-preview-close' aria-label='Masquer le trajet' title='Masquer le trajet'>&times;</button>",
      "<strong>TC " + escapeHtml(originLabel) + " indicatif" + escapeHtml(input.dataset.precision || "") + "</strong>",
      "<span>" + (Number.isFinite(stopCount) ? escapeHtml(Math.round(stopCount) + " arrets") : "Trajet calcule") + (Number.isFinite(transfers) ? " · " + escapeHtml(Math.round(transfers) + " chang.") : "") + "</span>",
      operators.length ? "<span>" + escapeHtml(operators.join(" -> ")) + "</span>" : "",
      Number.isFinite(route.nearbyMeters) ? "<span>Arrêt à " + route.nearbyMeters + " m à vol d’oiseau</span>" : "",
      "<a target='_blank' rel='noopener noreferrer' href='" + escapeHtml(planner) + "'>Horaires Google Maps &#8599;</a>"
    ].join("");
    const button = element.querySelector(".route-preview-close");
    if (button) {
      button.addEventListener("click", function () {
        removeRoutePreview(routePreviewKey(input));
      });
    }
    element.style.display = "block";
  }

  function ensureTransitTileLayer() {
    if (!window.L || !window.veilleImmoMap) {
      return null;
    }
    if (!transitTileLayer) {
      transitTileLayer = window.L.tileLayer(TRANSIT_TILE_URL, {
        maxZoom: 18,
        opacity: 0.72,
        attribution: TRANSIT_TILE_ATTRIBUTION
      });
      window.veilleImmoTransitTileLayer = transitTileLayer;
    }
    if (!window.veilleImmoMap.hasLayer(transitTileLayer)) {
      transitTileLayer.addTo(window.veilleImmoMap);
    }
    window.veilleImmoTransitTileLayerActive = true;
    return transitTileLayer;
  }

  function removeTransitTileLayerIfIdle() {
    const hasTransitPreview = Object.keys(routePreviewEntries).some(function (key) {
      return key.indexOf("transit|") === 0;
    });
    if (!hasTransitPreview && transitTileLayer && window.veilleImmoMap && window.veilleImmoMap.hasLayer(transitTileLayer)) {
      window.veilleImmoMap.removeLayer(transitTileLayer);
    }
    window.veilleImmoTransitTileLayerActive = Boolean(hasTransitPreview && transitTileLayer && window.veilleImmoMap && window.veilleImmoMap.hasLayer(transitTileLayer));
  }

  function routePreviewStyle(mode, kind) {
    if (mode === "bike") {
      return { color: "#0f8f63", weight: 5, opacity: 0.88, pane: "routePreviewPane" };
    }
    if (mode === "transit") {
      if (kind === "walk") {
        return { color: transitOperatorColor("walk"), weight: 4, opacity: 0.9, dashArray: "3 7", lineCap: "round", pane: "routePreviewPane" };
      }
      return { color: transitOperatorColor(kind || "other"), weight: kind === "train" ? 7 : 6, opacity: 0.96, pane: "routePreviewPane" };
    }
    return { color: "#d97706", weight: 4, opacity: 0.86, dashArray: "8 7", pane: "routePreviewPane" };
  }

  function routePreviewHitStyle() {
    return { color: "#000", weight: 30, opacity: 0, interactive: true, pane: "routePreviewPane" };
  }

  function routePreviewKey(input) {
    return [
      input.dataset.routeMode || "route",
      input.dataset.routeId || "",
      input.dataset.destLat || "",
      input.dataset.destLon || ""
    ].join("|");
  }

  function clearRoutePreviews() {
    if (routePreviewLayer && typeof routePreviewLayer.clearLayers === "function") {
      routePreviewLayer.clearLayers();
    }
    routePreviewEntries = {};
    if (window.veilleImmoMap && window.veilleImmoMap.getContainer) {
      window.veilleImmoMap.getContainer().classList.remove("route-preview-hide-popups");
    }
    hideRoutePreviewStatus();
    document.querySelectorAll(".route-preview-toggle:checked").forEach(function (input) {
      input.checked = false;
    });
    if (transitTileLayer && window.veilleImmoMap && window.veilleImmoMap.hasLayer(transitTileLayer)) {
      window.veilleImmoMap.removeLayer(transitTileLayer);
    }
    window.veilleImmoTransitTileLayerActive = false;
    window.veilleImmoRoutePreviewState = { count: 0, keys: [] };
  }

  function removeRoutePreview(key) {
    const layer = ensureRoutePreviewLayer();
    if (layer && routePreviewEntries[key]) {
      layer.removeLayer(routePreviewEntries[key]);
      delete routePreviewEntries[key];
    }
    document.querySelectorAll(".route-preview-toggle").forEach(function (input) {
      if (routePreviewKey(input) === key) {
        input.checked = false;
      }
    });
    if (!Object.keys(routePreviewEntries).length && window.veilleImmoMap && window.veilleImmoMap.getContainer) {
      window.veilleImmoMap.getContainer().classList.remove("route-preview-hide-popups");
      hideRoutePreviewStatus();
    }
    removeTransitTileLayerIfIdle();
    window.veilleImmoRoutePreviewState = { count: Object.keys(routePreviewEntries).length, keys: Object.keys(routePreviewEntries), lastAction: "route-click" };
  }

  async function fetchBikeRouteLine(origin, dest) {
    const url = "https://routing.openstreetmap.de/routed-bike/route/v1/bike/"
      + origin.lon + "," + origin.lat + ";" + dest.lon + "," + dest.lat
      + "?overview=full&geometries=geojson&steps=false";
    const response = await fetch(url, { headers: { "Accept": "application/json" } });
    if (!response.ok) {
      throw new Error("HTTP " + response.status);
    }
    const data = await response.json();
    const coordinates = data && data.routes && data.routes[0] && data.routes[0].geometry && data.routes[0].geometry.coordinates;
    if (!Array.isArray(coordinates) || coordinates.length < 2) {
      throw new Error("Route OSM vide");
    }
    return coordinates.map(function (point) {
      return [point[1], point[0]];
    });
  }

  function transitBbox(origin, dest) {
    const directKm = haversineKm(origin.lat, origin.lon, dest.lat, dest.lon);
    const margin = Math.min(0.14, Math.max(0.035, directKm / 150));
    const south = Math.min(origin.lat, dest.lat) - margin;
    const north = Math.max(origin.lat, dest.lat) + margin;
    const west = Math.min(origin.lon, dest.lon) - margin;
    const east = Math.max(origin.lon, dest.lon) + margin;
    return [south, west, north, east].map(function (value) {
      return Number(value).toFixed(6);
    }).join(",");
  }

  function transitOverpassQuery(origin, dest) {
    const bbox = transitBbox(origin, dest);
    return [
      "[out:json][timeout:25];",
      "(",
      "relation[\"type\"=\"route\"][\"route\"~\"^(train|subway|tram|light_rail|bus)$\"](" + bbox + ");",
      "way[\"railway\"~\"^(rail|tram|subway|light_rail)$\"](" + bbox + ");",
      ");",
      "out tags geom;"
    ].join("");
  }

  async function fetchOverpassJson(query) {
    let lastError = null;
    for (const endpoint of OVERPASS_ENDPOINTS) {
      const controller = new AbortController();
      const timer = window.setTimeout(function () {
        controller.abort();
      }, 9000);
      try {
        const url = endpoint + "?data=" + encodeURIComponent(query);
        const response = await fetch(url, {
          cache: "no-store",
          signal: controller.signal
        });
        if (!response.ok) {
          throw new Error("HTTP " + response.status + " via " + endpoint);
        }
        const data = await response.json();
        window.veilleImmoOverpassEndpoint = endpoint;
        return data;
      } catch (error) {
        lastError = error;
      } finally {
        window.clearTimeout(timer);
      }
    }
    throw lastError || new Error("Overpass indisponible");
  }

  async function fetchTransitRouteSegments(origin, dest) {
    const data = await fetchOverpassJson(transitOverpassQuery(origin, dest));
    const segments = [];
    (Array.isArray(data && data.elements) ? data.elements : []).forEach(function (element) {
      const kind = transitOperatorKind(element.tags || {});
      const mode = String(element.tags && element.tags.route || "transit").toLowerCase();
      if (element.type === "way" && Array.isArray(element.geometry)) {
        const points = element.geometry.map(function (point) {
          return [Number(point.lat), Number(point.lon)];
        }).filter(function (point) {
          return Number.isFinite(point[0]) && Number.isFinite(point[1]);
        });
        if (points.length >= 2) {
          const wayKind = transitOperatorKind(element.tags || {});
          const railway = String(element.tags && element.tags.railway || "").toLowerCase();
          segments.push({
            kind: wayKind !== "other" ? wayKind : (railway === "rail" ? "train" : "stib"),
            mode: railway || "transit",
            label: transitOperatorLabel(wayKind !== "other" ? wayKind : (railway === "rail" ? "train" : "stib")),
            points: points
          });
        }
        return;
      }
      (Array.isArray(element.members) ? element.members : []).forEach(function (member) {
        const geometry = Array.isArray(member.geometry) ? member.geometry : [];
        if (geometry.length < 2) {
          return;
        }
        const points = geometry.map(function (point) {
          return [Number(point.lat), Number(point.lon)];
        }).filter(function (point) {
          return Number.isFinite(point[0]) && Number.isFinite(point[1]);
        });
        if (points.length >= 2) {
          segments.push({ kind: kind, mode: mode, label: transitOperatorLabel(kind), points: points });
        }
      });
    });
    if (!segments.length) {
      throw new Error("Aucune ligne TC OSM");
    }
    return segments.slice(0, 2200);
  }

  function transitSpeedKmh(kind, mode) {
    if (kind === "walk") {
      return 4.8;
    }
    if (kind === "train") {
      return 48;
    }
    if (mode === "subway") {
      return 28;
    }
    if (mode === "tram") {
      return 20;
    }
    if (kind === "delijn" || kind === "tec") {
      return 22;
    }
    if (kind === "stib") {
      return 18;
    }
    return 20;
  }

  function transitPointKey(point) {
    return Number(point[0]).toFixed(5) + "," + Number(point[1]).toFixed(5);
  }

  function transitGraphNode(graph, point, forcedKey) {
    const key = forcedKey || transitPointKey(point);
    if (!graph.nodes.has(key)) {
      graph.nodes.set(key, {
        key: key,
        lat: Number(point[0]),
        lon: Number(point[1]),
        edges: [],
        special: Boolean(forcedKey)
      });
    }
    return graph.nodes.get(key);
  }

  function addTransitGraphEdge(graph, fromNode, toNode, meta) {
    const distanceKm = haversineKm(fromNode.lat, fromNode.lon, toNode.lat, toNode.lon);
    if (!Number.isFinite(distanceKm) || distanceKm <= 0 || distanceKm > 8) {
      return;
    }
    const speed = transitSpeedKmh(meta.kind, meta.mode);
    const penalty = meta.transfer ? 3.5 : 0;
    const minutes = (distanceKm / speed) * 60 + penalty;
    fromNode.edges.push({
      to: toNode.key,
      kind: meta.kind,
      mode: meta.mode,
      label: meta.label,
      distanceKm: distanceKm,
      minutes: minutes,
      transfer: Boolean(meta.transfer),
      points: [[fromNode.lat, fromNode.lon], [toNode.lat, toNode.lon]]
    });
    graph.edgeCount += 1;
  }

  function addTransitGraphEdgeBothWays(graph, aNode, bNode, meta) {
    addTransitGraphEdge(graph, aNode, bNode, meta);
    addTransitGraphEdge(graph, bNode, aNode, meta);
  }

  function buildTransitGraphFromSegments(segments) {
    const graph = { nodes: new Map(), edgeCount: 0 };
    (Array.isArray(segments) ? segments : []).forEach(function (segment) {
      const points = Array.isArray(segment.points) ? segment.points : [];
      for (let index = 1; index < points.length; index += 1) {
        const from = points[index - 1];
        const to = points[index];
        if (!Array.isArray(from) || !Array.isArray(to)) {
          continue;
        }
        const fromNode = transitGraphNode(graph, from);
        const toNode = transitGraphNode(graph, to);
        addTransitGraphEdgeBothWays(graph, fromNode, toNode, {
          kind: segment.kind || "other",
          mode: segment.mode || "transit",
          label: segment.label || transitOperatorLabel(segment.kind || "other")
        });
      }
    });
    return graph;
  }

  function addTransitTransferEdges(graph) {
    const nodes = Array.from(graph.nodes.values()).filter(function (node) { return !node.special; });
    const bucketSize = 0.0015;
    const buckets = new Map();
    nodes.forEach(function (node) {
      const x = Math.floor(node.lon / bucketSize);
      const y = Math.floor(node.lat / bucketSize);
      const key = x + "," + y;
      if (!buckets.has(key)) {
        buckets.set(key, []);
      }
      buckets.get(key).push(node);
    });
    const seen = new Set();
    let added = 0;
    nodes.forEach(function (node) {
      const x = Math.floor(node.lon / bucketSize);
      const y = Math.floor(node.lat / bucketSize);
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dy = -1; dy <= 1; dy += 1) {
          const bucket = buckets.get((x + dx) + "," + (y + dy));
          if (!bucket) {
            continue;
          }
          bucket.forEach(function (other) {
            if (other.key === node.key || added > 9000) {
              return;
            }
            const pairKey = node.key < other.key ? node.key + "|" + other.key : other.key + "|" + node.key;
            if (seen.has(pairKey)) {
              return;
            }
            seen.add(pairKey);
            const distanceKm = haversineKm(node.lat, node.lon, other.lat, other.lon);
            if (distanceKm > 0.075) {
              return;
            }
            addTransitGraphEdgeBothWays(graph, node, other, {
              kind: "walk",
              mode: "walk",
              label: "Correspondance a pied",
              transfer: true
            });
            added += 1;
          });
        }
      }
    });
    return added;
  }

  function nearestTransitGraphNodes(graph, point, maxKm, fallbackKm) {
    const candidates = Array.from(graph.nodes.values()).filter(function (node) {
      return !node.special;
    }).map(function (node) {
      return {
        node: node,
        distanceKm: haversineKm(point.lat, point.lon, node.lat, node.lon)
      };
    }).sort(function (a, b) {
      return a.distanceKm - b.distanceKm;
    });
    let selected = candidates.filter(function (candidate) {
      return candidate.distanceKm <= maxKm;
    });
    if (!selected.length) {
      selected = candidates.filter(function (candidate) {
        return candidate.distanceKm <= fallbackKm;
      });
    }
    return selected.slice(0, 12);
  }

  function addTransitAccessEdges(graph, key, point, candidates) {
    const accessNode = transitGraphNode(graph, [point.lat, point.lon], key);
    candidates.forEach(function (candidate) {
      addTransitGraphEdgeBothWays(graph, accessNode, candidate.node, {
        kind: "walk",
        mode: "walk",
        label: "Marche",
        transfer: false
      });
    });
  }

  function MinHeap() {
    this.items = [];
  }

  MinHeap.prototype.push = function (item) {
    this.items.push(item);
    let index = this.items.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.items[parent].priority <= item.priority) {
        break;
      }
      this.items[index] = this.items[parent];
      index = parent;
    }
    this.items[index] = item;
  };

  MinHeap.prototype.pop = function () {
    if (!this.items.length) {
      return null;
    }
    const first = this.items[0];
    const last = this.items.pop();
    if (this.items.length && last) {
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        if (left >= this.items.length) {
          break;
        }
        let child = left;
        if (right < this.items.length && this.items[right].priority < this.items[left].priority) {
          child = right;
        }
        if (this.items[child].priority >= last.priority) {
          break;
        }
        this.items[index] = this.items[child];
        index = child;
      }
      this.items[index] = last;
    }
    return first;
  };

  function shortestTransitPath(graph, startKey, endKey) {
    const distances = new Map();
    const previous = new Map();
    const heap = new MinHeap();
    distances.set(startKey, 0);
    heap.push({ key: startKey, priority: 0 });
    while (heap.items.length) {
      const current = heap.pop();
      if (!current || current.priority !== distances.get(current.key)) {
        continue;
      }
      if (current.key === endKey) {
        break;
      }
      const node = graph.nodes.get(current.key);
      if (!node) {
        continue;
      }
      node.edges.forEach(function (edge) {
        const nextDistance = current.priority + edge.minutes;
        const knownDistance = distances.has(edge.to) ? distances.get(edge.to) : Infinity;
        if (nextDistance < knownDistance) {
          distances.set(edge.to, nextDistance);
          previous.set(edge.to, { from: current.key, edge: edge });
          heap.push({ key: edge.to, priority: nextDistance });
        }
      });
    }
    return { minutes: distances.get(endKey), previous: previous };
  }

  function mergeTransitPathEdges(edges) {
    const parts = [];
    edges.forEach(function (edge) {
      const last = parts[parts.length - 1];
      if (last && last.kind === edge.kind && last.mode === edge.mode && last.label === edge.label) {
        last.points.push(edge.points[1]);
        last.minutes += edge.minutes;
        last.distanceKm += edge.distanceKm;
        return;
      }
      parts.push({
        kind: edge.kind,
        mode: edge.mode,
        label: edge.label,
        points: [edge.points[0], edge.points[1]],
        minutes: edge.minutes,
        distanceKm: edge.distanceKm
      });
    });
    return parts;
  }

  function buildTransitRouteFromSegments(origin, dest, segments) {
    const graph = buildTransitGraphFromSegments(segments);
    if (!graph.nodes.size) {
      throw new Error("Graphe TC vide");
    }
    const transferEdges = addTransitTransferEdges(graph);
    const startCandidates = nearestTransitGraphNodes(graph, origin, 1.1, 2.4);
    const endCandidates = nearestTransitGraphNodes(graph, dest, 1.1, 2.4);
    if (!startCandidates.length || !endCandidates.length) {
      throw new Error("Aucun acces TC proche");
    }
    addTransitAccessEdges(graph, "__origin", origin, startCandidates);
    addTransitAccessEdges(graph, "__destination", dest, endCandidates);
    const result = shortestTransitPath(graph, "__origin", "__destination");
    if (!Number.isFinite(result.minutes)) {
      throw new Error("Aucun chemin TC reconstruit");
    }
    const edges = [];
    let currentKey = "__destination";
    while (currentKey !== "__origin") {
      const step = result.previous.get(currentKey);
      if (!step) {
        throw new Error("Chemin TC incomplet");
      }
      edges.push(step.edge);
      currentKey = step.from;
    }
    edges.reverse();
    const parts = mergeTransitPathEdges(edges).filter(function (part) {
      return Array.isArray(part.points) && part.points.length >= 2;
    });
    if (!parts.length) {
      throw new Error("Chemin TC sans segment affichable");
    }
    return {
      parts: parts,
      minutes: result.minutes,
      graphNodes: graph.nodes.size,
      graphEdges: graph.edgeCount,
      transferEdges: transferEdges,
      networkSegments: Array.isArray(segments) ? segments.length : 0
    };
  }

  function addRoutePolyline(group, points, style, key) {
    ensureRoutePreviewPane();
    const baseStyle = Object.assign({ pane: "routePreviewPane" }, style || {});
    const haloStyle = Object.assign({}, baseStyle, {
      color: "#ffffff",
      weight: Math.max(9, Number(baseStyle.weight || 4) + 6),
      opacity: 0.92,
      dashArray: null,
      className: "route-preview-halo"
    });
    const halo = window.L.polyline(points, haloStyle).addTo(group);
    const line = window.L.polyline(points, Object.assign({}, baseStyle, { className: "route-preview-line" })).addTo(group);
    const hitLine = window.L.polyline(points, routePreviewHitStyle()).addTo(group);
    function clearThisRoute() {
      removeRoutePreview(key);
    }
    halo.on("click", clearThisRoute);
    line.on("click", clearThisRoute);
    hitLine.on("click", clearThisRoute);
    if (typeof halo.bringToFront === "function") {
      halo.bringToFront();
    }
    if (typeof line.bringToFront === "function") {
      line.bringToFront();
    }
    if (typeof hitLine.bringToFront === "function") {
      hitLine.bringToFront();
    }
    return line;
  }

  function fitRoutePreview(points) {
    if (!window.veilleImmoMap || !window.L || !Array.isArray(points) || points.length < 2) {
      return;
    }
    const bounds = window.L.latLngBounds(points);
    window.veilleImmoMap.fitBounds(bounds, { padding: [22, 22], maxZoom: 14 });
  }

  function transitDisplayParts(parts) {
    return (Array.isArray(parts) ? parts : []).filter(function (part) {
      return part
        && Array.isArray(part.points)
        && part.points.length >= 2;
    });
  }

  function drawTransitConnectors(group, connectors, key) {
    const allPoints = [];
    (Array.isArray(connectors) ? connectors : []).forEach(function (connector) {
      const lat = Number(connector && connector.lat);
      const lon = Number(connector && connector.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return;
      }
      const marker = window.L.circleMarker([lat, lon], {
        pane: "routePreviewPane",
        radius: connector.type === "change" ? 5 : 6,
        color: "#111827",
        weight: 2,
        fillColor: "#ffffff",
        fillOpacity: 1,
        opacity: 1,
        className: "route-stop-connector",
        interactive: true
      }).addTo(group);
      const name = connector.name || connector.line || "Arret";
      marker.bindTooltip(escapeHtml(name), {
        permanent: true,
        direction: "top",
        offset: [0, -7],
        className: "route-stop-tooltip"
      });
      marker.on("click", function () {
        removeRoutePreview(key);
      });
      if (typeof marker.bringToFront === "function") {
        marker.bringToFront();
      }
      allPoints.push([lat, lon]);
    });
    return allPoints;
  }

  function drawTransitRoute(group, route, key) {
    const allPoints = [];
    transitDisplayParts(route && route.parts).forEach(function (part) {
      addRoutePolyline(group, part.points, routePreviewStyle("transit", part.kind), key);
      (Array.isArray(part.points) ? part.points : []).forEach(function (point) {
        allPoints.push(point);
      });
    });
    drawTransitConnectors(group, route && route.connectors, key).forEach(function (point) {
      allPoints.push(point);
    });
    return allPoints;
  }

  async function drawRoutePreview(input) {
    if (!input) {
      return;
    }
    const layer = ensureRoutePreviewLayer();
    if (!layer) {
      input.checked = false;
      return;
    }
    const key = routePreviewKey(input);
    if (!input.checked) {
      if (routePreviewEntries[key]) {
        layer.removeLayer(routePreviewEntries[key]);
        delete routePreviewEntries[key];
      }
      if (!Object.keys(routePreviewEntries).length && window.veilleImmoMap && window.veilleImmoMap.getContainer) {
        window.veilleImmoMap.getContainer().classList.remove("route-preview-hide-popups");
        hideRoutePreviewStatus();
      }
      removeTransitTileLayerIfIdle();
      window.veilleImmoRoutePreviewState = {
        count: Object.keys(routePreviewEntries).length,
        keys: Object.keys(routePreviewEntries),
        transitTileLayerActive: Boolean(window.veilleImmoTransitTileLayerActive)
      };
      return;
    }
    const mode = input.dataset.routeMode || "bike";
    const origin = { lat: Number(input.dataset.originLat), lon: Number(input.dataset.originLon) };
    const dest = { lat: Number(input.dataset.destLat), lon: Number(input.dataset.destLon) };
    if (!Number.isFinite(origin.lat) || !Number.isFinite(origin.lon) || !Number.isFinite(dest.lat) || !Number.isFinite(dest.lon)) {
      input.checked = false;
      return;
    }
    const precomputedTransitRoute = mode === "transit" ? transitRouteForDestination(input.dataset.listingKey, input.dataset.originKey, dest) : null;
    if (mode === "transit" && !precomputedTransitRoute) {
      input.checked = false;
      window.veilleImmoTransitPreviewState = {
        segments: 0,
        source: "gtfs-precomputed",
        unavailable: true,
        straightFallback: false,
        error: "Aucun parcours TC pre-calcule pour cette annonce"
      };
      return;
    }
    const directPoints = [[origin.lat, origin.lon], [dest.lat, dest.lon]];
    let source = "loading";
    if (routePreviewEntries[key]) {
      layer.removeLayer(routePreviewEntries[key]);
    }
    const group = window.L.layerGroup().addTo(layer);
    routePreviewEntries[key] = group;
    fitRoutePreview(directPoints);
    if (mode === "transit") {
      if (transitTileLayer && window.veilleImmoMap && window.veilleImmoMap.hasLayer(transitTileLayer)) {
        window.veilleImmoMap.removeLayer(transitTileLayer);
      }
      window.veilleImmoTransitTileLayerActive = false;
      if (window.veilleImmoMap && window.veilleImmoMap.getContainer) {
        window.veilleImmoMap.getContainer().classList.add("route-preview-hide-popups");
      }
      window.veilleImmoTransitPreviewState = {
        segments: precomputedTransitRoute && Array.isArray(precomputedTransitRoute.parts) ? precomputedTransitRoute.parts.length : 0,
        layerOnly: true,
        status: "loading-gtfs-precomputed-geometry",
        source: "gtfs-precomputed",
        stopCount: precomputedTransitRoute ? precomputedTransitRoute.stopCount : null,
        fallback: false,
        straightFallback: false
      };
    } else {
      if (window.veilleImmoMap && window.veilleImmoMap.getContainer) {
        window.veilleImmoMap.getContainer().classList.add("route-preview-hide-popups");
      }
      addRoutePolyline(group, directPoints, routePreviewStyle(mode, "other"), key);
    }
    window.veilleImmoRoutePreviewState = {
      count: Object.keys(routePreviewEntries).length,
      keys: Object.keys(routePreviewEntries),
      lastSource: mode === "transit" ? "gtfs-transit-route-loading" : "direct-loading",
      lastMode: mode,
      transitTileLayerActive: Boolean(window.veilleImmoTransitTileLayerActive)
    };

    if (mode === "bike") {
      try {
        const points = await fetchBikeRouteLine(origin, dest);
        if (routePreviewEntries[key] === group && typeof group.clearLayers === "function") {
          group.clearLayers();
          addRoutePolyline(group, points, routePreviewStyle(mode), key);
          fitRoutePreview(points);
          source = "osm-bike";
        }
      } catch (error) {
        source = "direct-fallback";
      }
    } else if (mode === "transit") {
      try {
        const route = precomputedTransitRoute;
        const displayParts = transitDisplayParts(route.parts);
        if (!displayParts.length) {
          throw new Error("Aucun segment TC GTFS affichable");
        }
        if (routePreviewEntries[key] === group && typeof group.clearLayers === "function") {
          group.clearLayers();
          const allPoints = drawTransitRoute(group, route, key);
          fitRoutePreview(allPoints.length ? allPoints : directPoints);
          source = "gtfs-transit-graph";
          if (window.veilleImmoMap && window.veilleImmoMap.getContainer) {
            window.veilleImmoMap.getContainer().classList.add("route-preview-hide-popups");
          }
          showTransitRouteStatus(input, route);
          window.veilleImmoTransitPreviewState = {
            segments: displayParts.length,
            layerOnly: false,
            source: "gtfs-precomputed",
            nearbyMeters: route.nearbyMeters,
            stopCount: route.stopCount,
            transfers: route.transfers,
            originStop: route.originStop,
            destinationStop: route.destinationStop,
            operators: displayParts.reduce(function (acc, part) {
              acc[part.kind] = (acc[part.kind] || 0) + 1;
              return acc;
            }, {}),
            fallback: false,
            straightFallback: false
          };
        }
      } catch (error) {
        source = "gtfs-transit-unavailable";
        if (group && typeof group.clearLayers === "function") {
          group.clearLayers();
        }
        if (layer && routePreviewEntries[key]) {
          layer.removeLayer(routePreviewEntries[key]);
          delete routePreviewEntries[key];
        }
        input.checked = false;
        if (window.veilleImmoMap && window.veilleImmoMap.getContainer) {
          window.veilleImmoMap.getContainer().classList.remove("route-preview-hide-popups");
        }
        hideRoutePreviewStatus();
        removeTransitTileLayerIfIdle();
        window.veilleImmoTransitPreviewState = {
          segments: 0,
          layerOnly: false,
          fallback: false,
          straightFallback: false,
          unavailable: true,
          source: "gtfs-precomputed",
          error: error && error.message ? error.message : "Aucun parcours TC pre-calcule exploitable"
        };
      }
    }
    if (routePreviewEntries[key] !== group) {
      return;
    }
    if (mode !== "transit" && window.veilleImmoMap && window.veilleImmoMap.getContainer) {
      window.veilleImmoMap.getContainer().classList.add("route-preview-hide-popups");
    }
    window.veilleImmoRoutePreviewState = {
      count: Object.keys(routePreviewEntries).length,
      keys: Object.keys(routePreviewEntries),
      lastSource: source,
      lastMode: mode,
      transitTileLayerActive: Boolean(window.veilleImmoTransitTileLayerActive)
    };
  }

  function installRoutePreviewHandlers() {
    if (document.documentElement.dataset.routePreviewHandlers !== "1") {
      document.documentElement.dataset.routePreviewHandlers = "1";
      document.addEventListener("change", function (event) {
        const input = event.target && event.target.closest ? event.target.closest(".route-preview-toggle") : null;
        if (!input) {
          return;
        }
        event.stopPropagation();
        drawRoutePreview(input);
      }, true);
    }
    if (window.veilleImmoMap && typeof window.veilleImmoMap.on === "function" && !window.veilleImmoRoutePopupCloseBound) {
      window.veilleImmoRoutePopupCloseBound = true;
      window.veilleImmoMap.on("popupclose", function () {
        clearRoutePreviews();
      });
    }
  }

  function installFavoriteHandlers() {
    if (document.documentElement.dataset.favoriteHandlers === "1") {
      return;
    }
    document.documentElement.dataset.favoriteHandlers = "1";
    document.addEventListener("click", function (event) {
      const button = event.target && event.target.closest ? event.target.closest(".favorite-toggle-button") : null;
      if (!button) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const id = button.dataset.favoriteId;
      setFavoriteListing(id, !favoriteListingIds.has(id));
    }, true);
  }

  function renderDiagnosticSummary(diagnostics) {
    if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
      return "";
    }
    const groups = diagnostics.reduce(function (acc, item) {
      const source = String(item.source || "Source inconnue");
      const status = String(item.status || "Etat inconnu");
      const key = source + "||" + status;
      if (!acc[key]) {
        acc[key] = { source: source, status: status, count: 0, message: item.message || "", url: item.url || "" };
      }
      acc[key].count += 1;
      return acc;
    }, {});
    const rows = Object.keys(groups).sort().map(function (key) {
      const group = groups[key];
      return [
        "<tr>",
        "<td>" + escapeHtml(group.source) + "</td>",
        "<td>" + escapeHtml(group.status) + "</td>",
        "<td>" + escapeHtml(group.count) + "</td>",
        "<td>" + escapeHtml(group.message || "") + "</td>",
        "</tr>"
      ].join("");
    }).join("");
    return [
      "<details class='source-diagnostic-details'>",
      "<summary>Diagnostic technique des sources consultees</summary>",
      "<table><thead><tr><th>Source</th><th>Etat</th><th>Nb</th><th>Exemple</th></tr></thead><tbody>",
      rows,
      "</tbody></table>",
      "</details>"
    ].join("");
  }

  function renderPhotoStrip(listing) {
    const sources = dedupePhotoUrls(listing);
    if (!sources.length) {
      return "<div class='photo-strip'><div class='photo-empty'>Photos non disponibles depuis cette source</div></div>";
    }
    return "<div class='photo-strip'>" + sources.slice(0, 12).map(function (src, index) {
      return [
        "<button type='button' class='photo-button' data-photo-src='" + escapeHtml(src) + "' data-photo-title='" + escapeHtml((listing.title || "Annonce") + " - photo " + (index + 1)) + "'>",
        "<img loading='lazy' src='" + escapeHtml(src) + "' alt='Photo annonce'>",
        "</button>"
      ].join("");
    }).join("") + "</div>";
  }

  function photoUrlKey(url) {
    const raw = String(url || "").trim();
    if (!raw) {
      return "";
    }
    try {
      const parsed = new URL(raw, window.location.href);
      const imageMatch = parsed.pathname.match(/\/images\/([^/]+)\//i);
      if (imageMatch) {
        return "image:" + imageMatch[1].toLowerCase();
      }
      return (parsed.origin + parsed.pathname)
        .replace(/\/(?:thumbnail-webp\/[^/?#]+|gallery-like-image\/[^?#]+)$/i, "")
        .toLowerCase();
    } catch (error) {
      return raw.replace(/[?#].*$/, "").toLowerCase();
    }
  }

  function dedupePhotoUrls(listing) {
    const rawPhotos = Array.isArray(listing.photoUrls) ? listing.photoUrls.filter(Boolean) : [];
    const allPhotos = rawPhotos.length ? rawPhotos : (listing.photoUrl ? [listing.photoUrl] : []);
    const hasImmovlanImages = allPhotos.some(function (url) {
      return /api-image\.immovlan\.be\/v1\/property\/[^/]+\/images\//i.test(String(url || ""));
    });
    const filtered = hasImmovlanImages
      ? allPhotos.filter(function (url) {
        return !/api-image\.immovlan\.be\/v1\/property\/[^/]+\/(?:thumbnail-webp|gallery-like-image)\//i.test(String(url || ""));
      })
      : allPhotos;
    const seen = new Set();
    return filtered.filter(function (url) {
      const key = photoUrlKey(url);
      if (!key || seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }

  function slugForPath(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  }

  function secondHandSearchUrl(location, maxPrice) {
    const category = currentSearchMode === "land" ? "terrains-terrains-a-batir" : "maisons-a-vendre";
    return "https://www.2ememain.be/l/immo/" + category + "/q/" + encodeURIComponent(slugForPath(location.name)) + "/?priceTo=" + encodeURIComponent(maxPrice);
  }

  function facebookMarketplaceSearchUrl(location, maxPrice) {
    return "https://www.facebook.com/marketplace/search/?query=" + encodeURIComponent(activeSearchProfile().labelSingular + " a vendre " + location.name + " " + maxPrice);
  }

  function privateWebSearchUrl(location, maxPrice) {
    return "https://www.bing.com/search?q=" + encodeURIComponent(activeSearchProfile().labelSingular + " a vendre " + location.name + " " + maxPrice + " particulier sans agence");
  }

  function locationByKey(config, key) {
    return configLocations(config).find(function (location) {
      return locationKey(location.name || location.postalCode || "") === key;
    }) || null;
  }

  function updatePrivateSourceLinks() {
    if (!latestConfig) {
      return;
    }
    const maxPrice = Number(currentPriceMax || configuredPriceMax(latestConfig));
    document.querySelectorAll("[data-private-source][data-private-location]").forEach(function (button) {
      const location = locationByKey(latestConfig, button.dataset.privateLocation);
      if (!location) {
        return;
      }
      if (button.dataset.privateSource === "2ememain") {
        button.dataset.externalUrl = secondHandSearchUrl(location, maxPrice);
      } else if (button.dataset.privateSource === "facebook") {
        button.dataset.externalUrl = facebookMarketplaceSearchUrl(location, maxPrice);
      } else if (button.dataset.privateSource === "web") {
        button.dataset.externalUrl = privateWebSearchUrl(location, maxPrice);
      }
    });
  }

  function isPrivateListing(listing) {
    return sourceKind(listing && listing.source) === "p2p";
  }

  function hasUsablePrivateListing(listing) {
    if (!isPrivateListing(listing)) {
      return true;
    }
    const sellerName = String(listing.agentName || "").trim();
    const sellerProfile = String(listing.agentWebsite || "").trim();
    const hasSpecificSeller = sellerName && !/^particulier(?:\s+2ememain)?$/i.test(sellerName);
    const hasSpecificProfile = sellerProfile && !/^https:\/\/www\.2ememain\.be\/?$/i.test(sellerProfile);
    const hasContact = Boolean(String(listing.agentPhone || listing.agentEmail || "").trim() || hasSpecificSeller || hasSpecificProfile);
    const hasDetails = Number(listing.surfaceM2 || 0) > 0 || Number(listing.bedrooms || 0) > 0;
    return dedupePhotoUrls(listing).length > 0 && hasDetails && hasContact;
  }

  function renderPrivateSourceLinks(config) {
    const locations = Array.isArray(config && config.locations) ? config.locations : [];
    const maxPrice = Number(currentPriceMax || configuredPriceMax(config));
    if (!locations.length) {
      return "";
    }
    const rows = locations.map(function (location) {
      const key = locationKey(location.name || location.postalCode || "");
      return [
        "<tr>",
        "<td>" + escapeHtml(location.name || "") + "</td>",
        "<td><button type='button' class='external-link-button' data-private-source='2ememain' data-private-location='" + escapeHtml(key) + "' data-external-url='" + escapeHtml(secondHandSearchUrl(location, maxPrice)) + "'>2ememain</button></td>",
        "<td><button type='button' class='external-link-button' data-private-source='facebook' data-private-location='" + escapeHtml(key) + "' data-external-url='" + escapeHtml(facebookMarketplaceSearchUrl(location, maxPrice)) + "'>Facebook</button></td>",
        "<td><button type='button' class='external-link-button' data-private-source='web' data-private-location='" + escapeHtml(key) + "' data-external-url='" + escapeHtml(privateWebSearchUrl(location, maxPrice)) + "'>Web privé</button></td>",
        "</tr>"
      ].join("");
    }).join("");
    return [
      "<section id='privateSourceLinks'>",
      "<h3>Liens de controle particulier a particulier</h3>",
      "<div class='other-source-note'>Ces liens restent en bas de section. Les annonces particulier a particulier ne sont affichees en cartes que si elles ont des photos, des details de surface ou chambres et un contact ou profil vendeur exploitable.</div>",
      "<table><thead><tr><th>Commune</th><th>2ememain</th><th>Facebook Marketplace</th><th>Recherche web</th></tr></thead><tbody>",
      rows,
      "</tbody></table>",
      "</section>"
    ].join("");
  }

  function legacyListingHeading() {
    return Array.from(document.querySelectorAll("h2")).find(function (heading) {
      return /annonces trouvees automatiquement/i.test(heading.textContent || "");
    }) || null;
  }

  function listingInsertionAnchor() {
    return document.getElementById("allListingsSection") || legacyListingHeading();
  }

  function enhanceResponsiveTables(root) {
    const scope = root && root.querySelectorAll ? root : document;
    scope.querySelectorAll("table").forEach(function (table) {
      const labels = Array.from(table.querySelectorAll("thead th")).map(function (header) {
        return (header.textContent || "").trim();
      });
      if (!labels.length) {
        return;
      }
      table.classList.add("responsive-data-table");
      table.querySelectorAll("tbody tr").forEach(function (row) {
        Array.from(row.children).forEach(function (cell, index) {
          if (cell.tagName === "TD") {
            cell.setAttribute("data-label", labels[index] || "Information");
          }
        });
      });
    });
  }

  function agencyContactBlocks() {
    const main = document.querySelector("main") || document.body;
    return Array.from(main.querySelectorAll("h2")).filter(function (heading) {
      return /^agences (detectees|détectées|locales)/i.test((heading.textContent || "").trim());
    }).map(function (heading) {
      const nodes = [];
      let node = heading;
      while (node && (node === heading || node.tagName !== "H2")) {
        nodes.push(node);
        node = node.nextElementSibling;
      }
      return nodes;
    });
  }

  function enforceContentOrder() {
    const map = document.getElementById("map");
    const listings = document.getElementById("allListingsSection");
    if (!map || !listings || !map.parentNode) {
      return listings;
    }
    map.parentNode.insertBefore(listings, map.nextSibling);
    let cursor = listings;
    agencyContactBlocks().forEach(function (block) {
      block.forEach(function (node) {
        cursor.parentNode.insertBefore(node, cursor.nextSibling);
        cursor = node;
      });
    });
    enhanceResponsiveTables(document);
    return cursor;
  }

  function removeLegacyListingSection() {
    const heading = legacyListingHeading();
    if (!heading) {
      return;
    }
    const next = heading.nextElementSibling;
    if (next && next.classList && next.classList.contains("cards")) {
      next.remove();
    }
    heading.remove();
  }

  function renderOtherSources(payload, config) {
    const listings = Array.isArray(payload && payload.listings) ? payload.listings : [];
    const others = listings.filter(function (listing) {
      return String(listing.source || "").toLowerCase() !== "immoweb";
    });
    const properOthers = others.filter(function (listing) {
      return !isPrivateListing(listing) || hasUsablePrivateListing(listing);
    });
    const usableSecondHandCount = properOthers.filter(function (listing) {
      return String(listing.source || "").toLowerCase().indexOf("2ememain") !== -1;
    }).length;
    const existing = document.getElementById("otherSourcesSection");
    if (existing) {
      existing.remove();
    }

    const listingsSection = document.getElementById("allListingsSection");
    const anchor = listingsSection || listingInsertionAnchor();
    if (!anchor || !anchor.parentNode) {
      return;
    }

    const counts = sourceCounts(listings);
    const localAgencyCount = counts["Agence locale (site direct)"] || 0;
    const immovlanCount = counts.Immovlan || 0;
    const zimmoCount = counts.Zimmo || 0;
    const secondHandCount = counts["2ememain"] || 0;
    const zimmoMessage = zimmoCount > 0
      ? zimmoCount + " annonce(s) intégrée(s)."
      : sourceZeroReason("zimmo") === "inactif"
        ? "Import Apify inactif (APIFY_TOKEN absent)."
        : "Aucune annonce intégrée. État de la collecte : " + (sourceZeroReason("zimmo") || "inconnu") + ".";
    const agencyMessage = localAgencyCount > 0
      ? localAgencyCount + " annonce(s) integree(s) depuis les sites directs."
      : "0 annonce integree depuis sites directs; les agences OpenStreetMap restent disponibles comme contacts/cartographie.";
    const section = document.createElement("section");
    section.id = "otherSourcesSection";
    section.innerHTML = [
      "<h2>Autres sources</h2>",
      "<div class='other-source-note'>Sources publiees dans cette PWA: Immoweb " + (counts.Immoweb || 0) + ", Immovlan " + immovlanCount + ", Zimmo " + zimmoCount + ", agences locales " + localAgencyCount + ", 2ememain " + secondHandCount + ".</div>",
      "<div class='source-diagnostic-list'>",
      "<div class='source-diagnostic-item'><strong>Agences locales</strong>" + agencyMessage + "</div>",
      "<div class='source-diagnostic-item'><strong>Zimmo</strong>" + zimmoMessage + "</div>",
      "<div class='source-diagnostic-item'><strong>Immovlan</strong>Extraction avancee active: HTML public, donnees structurees JSON-LD et endpoint telephone public. " + immovlanCount + " annonce(s) integree(s).</div>",
      "<div class='source-diagnostic-item'><strong>2ememain</strong>Extraction avancee active via pages publiques et window.__CONFIG__. " + usableSecondHandCount + " annonce(s) exploitable(s) en cartes sur " + secondHandCount + " candidate(s) publiee(s).</div>",
      "<div class='source-diagnostic-item'><strong>Facebook Marketplace</strong>Lien de controle ajoute. Extraction automatique non active sans session utilisateur.</div>",
      "</div>",
      renderDiagnosticSummary(payload.sourceDiagnostics)
    ].join("");
    const agencyTail = enforceContentOrder();
    if (agencyTail && agencyTail.parentNode) {
      agencyTail.parentNode.insertBefore(section, agencyTail.nextSibling);
    } else if (listingsSection) {
      listingsSection.parentNode.insertBefore(section, listingsSection.nextSibling);
    } else {
      anchor.parentNode.insertBefore(section, anchor);
    }
    enhanceResponsiveTables(section);
  }

  function renderUnifiedListings(payload, config) {
    const listings = (Array.isArray(payload && payload.listings) ? payload.listings : []).filter(function (listing) {
      return hasUsablePrivateListing(listing);
    });
    const existing = document.getElementById("allListingsSection");
    if (existing) {
      existing.remove();
    }
    const anchor = listingInsertionAnchor();
    const parent = anchor && anchor.parentNode ? anchor.parentNode : document.querySelector("main") || document.body;
    const section = document.createElement("section");
    section.id = "allListingsSection";
    section.innerHTML = [
      "<h2>Annonces exploitables</h2>",
      listings.length ? "<section class='cards' id='dataListingCards'>" + listings.map(renderOtherSourceCard).join("") + "</section>" : "<div class='empty'>Aucune annonce exploitable dans le dernier jeu de donnees publie.</div>",
      renderPrivateSourceLinks(config)
    ].join("");
    const map = document.getElementById("map");
    if (map && map.parentNode) {
      map.parentNode.insertBefore(section, map.nextSibling);
    } else if (anchor && anchor.parentNode) {
      parent.insertBefore(section, anchor);
    } else {
      parent.appendChild(section);
    }
    removeLegacyListingSection();
    enforceContentOrder();
    enhanceResponsiveTables(section);
  }

  function renderOtherSourceCard(listing) {
    const details = [];
    if (listing.locality) {
      details.push("<div><span class='fact-label'>Commune</span> " + escapeHtml(listing.locality) + "</div>");
    }
    if (listing.requestedLocation) {
      details.push("<div><span class='fact-label'>Recherche</span> " + escapeHtml(listing.requestedLocation) + "</div>");
    }
    if (Number(listing.bedrooms || 0) > 0) {
      details.push("<div><span class='fact-label'>Ch.</span> " + escapeHtml(listing.bedrooms) + "</div>");
    }
    if (Number(listing.surfaceM2 || 0) > 0) {
      details.push("<div><span class='fact-label'>Surface</span> " + escapeHtml(listing.surfaceM2) + " m2</div>");
    }
    const contactParts = [];
    if (listing.agentPhone) {
      contactParts.push("<a href='tel:" + escapeHtml(listing.agentPhone) + "'>" + escapeHtml(listing.agentPhone) + "</a>");
    }
    if (listing.agentEmail) {
      contactParts.push("<a href='mailto:" + escapeHtml(listing.agentEmail) + "'>" + escapeHtml(listing.agentEmail) + "</a>");
    }
    if (listing.agentWebsite) {
      contactParts.push("<button type='button' class='external-link-button' data-external-url='" + escapeHtml(listing.agentWebsite) + "'>Site agence</button>");
    }
    return [
      "<article class='listing-card" + (listingIsUnderOption(listing) ? " is-under-option" : "") + (listingIsNew(listing) ? " is-new-listing" : "") + "' id='listing-other-" + escapeHtml(listing.id || listing.url || "") + "'>",
      renderPhotoStrip(listing),
      "<div class='listing-body'>",
      renderNewListingBadge(listing),
      renderSourceBadge(listing.source, listing),
      "<div class='listing-title'>" + escapeHtml(listing.title || "Annonce autre source") + "</div>",
      "<div class='facts'><div><span class='fact-label'>Prix</span> <span class='price'>" + escapeHtml(formatPrice(listing.price)) + "</span></div>" + details.join("") + "</div>",
      "<div class='links'><button type='button' class='external-link-button' data-external-url='" + escapeHtml(listing.url || "#") + "'>Ouvrir l'annonce</button></div>",
      listing.address ? "<div class='small'>" + escapeHtml(listing.address) + "</div>" : "",
      "<details class='contact listing-contact-details'><summary>Contact / agence</summary><strong>" + escapeHtml(listing.agentName || listing.source || "Source") + "</strong>" + (contactParts.length ? "<br>" + contactParts.join(" · ") : "") + "</details>",
      "</div>",
      "</article>"
    ].join("");
  }

  function setRebuildFeedback(message, busy) {
    const button = document.getElementById("reportRebuildButton");
    const status = document.getElementById("reportRebuildStatus");
    if (button) {
      button.disabled = Boolean(busy);
      button.textContent = busy ? "Recalcul..." : "Recalculer";
      button.setAttribute("aria-busy", busy ? "true" : "false");
    }
    if (status) {
      status.textContent = message || "";
    }
    if (message) {
      showStatus(message);
    }
  }

  async function refreshReportData(manual) {
    try {
      if (manual) {
        setRebuildFeedback("Clic confirme. Recalcul en cours...", true);
      }
      const payload = await fetchResults();
      let config = latestConfig;
      try {
        config = await fetchConfig();
      } catch (error) {
      }
      try {
        latestLocationBoundaries = await fetchLocationBoundaries();
      } catch (error) {
        latestLocationBoundaries = latestLocationBoundaries || { type: "FeatureCollection", features: [] };
      }
      try {
        latestLocationDistances = await fetchLocationDistances();
      } catch (error) {
        latestLocationDistances = latestLocationDistances || { schemaVersion: 1, distances: {} };
      }
      try {
        latestTransitRoutes = await fetchTransitRoutes();
      } catch (error) {
        latestTransitRoutes = latestTransitRoutes || { schemaVersion: 1, routes: {}, diagnostics: { unavailable: true } };
      }
      indexTransitStops();
      latestPayload = payload;
      latestConfig = config || latestConfig;
      window.veilleImmoLocationDistances = latestLocationDistances;
      window.veilleImmoTransitRoutes = latestTransitRoutes;
      updateNewListingState(payload);
      updateReportHeader(payload, latestConfig);
      annotateSourceBadges(payload);
      syncSourceMapMarkers(payload);
      installRoutePreviewHandlers();
      injectPriceFilter(payload, latestConfig);
      injectNewListingFilter();
      if (latestConfig) {
        injectLocationFilter(latestConfig);
      }
      renderUnifiedListings(payload, latestConfig);
      renderOtherSources(payload, latestConfig);
      annotateSourceBadges(payload);
      syncSourceMapMarkers(payload);
      refreshNewListingUi(payload);
      installRoutePreviewHandlers();
      scheduleMapEnhancements("refresh");
      applyPriceFilter();
      renderDailyRefreshStatus();
      if (manual) {
        setRebuildFeedback("Recalcul termine: carte et liste mises a jour.", false);
      }
      return payload;
    } catch (error) {
      if (manual) {
        setRebuildFeedback("Recalcul impossible pour le moment.", false);
      }
      throw error;
    }
  }

  async function notifyNewListings(newListings) {
    if (!("Notification" in window) || Notification.permission !== "granted" || newListings.length === 0) {
      return;
    }
    const registration = "serviceWorker" in navigator ? await navigator.serviceWorker.ready : null;
    const profile = activeSearchProfile();
    const title = newListings.length === 1 ? "1 nouveau bien — " + profile.label : newListings.length + " nouveaux biens — " + profile.label;
    const body = listingText(newListings[0]);
    if (registration && registration.showNotification) {
      registration.showNotification(title, {
        body: body,
        icon: "icons/icon-192.png",
        badge: "icons/icon-192.png",
        tag: "veille-immo-new-listings",
        data: { url: "./" }
      });
      return;
    }
    new Notification(title, { body: body, icon: "icons/icon.svg" });
  }

  async function checkForNewListings(manual) {
    try {
      const payload = await fetchResults();
      const openingBaseline = openingBaselineIds();
      const listings = Array.isArray(payload.listings) ? payload.listings : [];
      const initialized = localStorage.getItem(modeStorageKey(INIT_KEY)) === "1";
      const seenIds = seenIdsFromStorage();
      const nextSeenIds = new Set(seenIds);
      const newListings = [];
      const now = Date.now();

      listings.forEach(function (listing) {
        const id = listingNewId(listing);
        const launchIds = listingLaunchIds(listing);
        if (!id || !launchIds.length) {
          return;
        }
        const knownBefore = openingBaseline.available
          ? launchIds.some(function (candidate) { return openingBaseline.ids.has(candidate); })
          : launchIds.some(function (candidate) { return seenIds.has(candidate); });
        if ((openingBaseline.available || initialized || listingIsRecentByPublicationOnly(listing, now))
            && listingMatchesNewListingRule(listing, knownBefore, now)) {
          newListings.push(listing);
        }
        launchIds.forEach(function (candidate) {
          nextSeenIds.add(candidate);
        });
      });

      saveSeenIds(nextSeenIds);
      await notifyNewListings(newListings);

      if (manual) {
        updateNewListingState(payload);
        updateNewListingControls();
        applyPriceFilter();
      }

      if (manual && newListingIds.size === 0) {
        alert("Aucune nouvelle annonce detectee.");
      }
    } catch (error) {
      if (manual) {
        alert("Verification impossible pour le moment.");
      }
    }
  }

  async function requestNotifications() {
    if (!("Notification" in window)) {
      alert("Notifications non disponibles dans ce navigateur.");
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission === "granted") {
      await checkForNewListings(true);
    }
  }

  async function promptInstall() {
    if (!deferredInstallPrompt) {
      alert("Dans Chrome Android : menu puis Ajouter a l'ecran d'accueil.");
      return;
    }
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    updateInstallButtons();
  }

  function updateInstallButtons() {
    const hidden = isStandalone() || !deferredInstallPrompt;
    const floatingButton = document.getElementById("pwaInstallFloatingButton");
    const pageButton = document.getElementById("installButton");
    if (floatingButton) {
      floatingButton.hidden = hidden;
    }
    if (pageButton) {
      pageButton.hidden = hidden;
    }
  }

  window.addEventListener("beforeinstallprompt", function (event) {
    event.preventDefault();
    deferredInstallPrompt = event;
    updateInstallButtons();
  });

  window.addEventListener("appinstalled", function () {
    deferredInstallPrompt = null;
    updateInstallButtons();
  });

  let refreshing = false;
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("controllerchange", function () {
      if (refreshing) {
        return;
      }
      refreshing = true;
      window.location.reload();
    });
  }

  function brusselsDay(value) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Brussels", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
  }

  function renderDailyRefreshStatus() {
    const banner = document.getElementById("dailyRefreshStatus");
    if (!banner) return;
    const busy = ["checking", "running", "pending", "publishing", "loading"].includes(dailyRefreshState);
    const messages = {
      checking: "Étape 1 sur 4 · Vérification du rapport disponible",
      pending: "Étape 1 sur 4 · Demande reçue, en attente du démarrage",
      running: "Étape 2 sur 4 · Recherche de nouvelles annonces et mise à jour des annonces connues",
      publishing: "Étape 3 sur 4 · En attente de la publication du rapport",
      loading: "Étape 4 sur 4 · Chargement des annonces publiées",
      current: "Données actualisées pour aujourd'hui.",
      failed: "Actualisation impossible — dernières données conservées."
    };
    banner.dataset.state = dailyRefreshState;
    banner.setAttribute("aria-busy", String(busy));
    banner.querySelector(".daily-refresh-icon").hidden = !busy;
    banner.querySelector(".daily-refresh-message").textContent = messages[dailyRefreshState] || messages.failed;
    const work = banner.querySelector(".daily-refresh-work");
    work.hidden = dailyRefreshState !== "running";
    if (!work.hidden) {
      work.textContent = dailyWork
        ? (dailyWork.property === "maison" ? "Maisons" : "Terrains") + " · " + dailyWork.source + " · "
          + dailyWork.done + " / " + dailyWork.total + " " + progressUnits.get(dailyWork.source)
          + " · Dernière mesure à " + new Date(dailyWork.updatedAt).toLocaleTimeString("fr-BE")
        : "En attente de la première mesure du collecteur.";
    }
    const contact = banner.querySelector(".daily-refresh-contact");
    contact.hidden = !dailyStatusReceivedAt || !busy;
    if (!contact.hidden) contact.textContent = " · Dernier état reçu à " + new Date(dailyStatusReceivedAt).toLocaleTimeString("fr-BE");
    banner.querySelector(".daily-refresh-date").textContent = latestPayload && latestPayload.generatedAt
      ? "Données affichées : " + formatDate(latestPayload.generatedAt) : "Chargement des dernières données disponibles.";
    banner.querySelector("button").hidden = dailyRefreshState !== "failed";
    window.veilleImmoDailyRefreshState = dailyRefreshState;
  }

  function installDailyRefreshBanner() {
    if (document.getElementById("dailyRefreshStatus")) return;
    const style = document.createElement("style");
    style.textContent = ".daily-refresh{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 16px;margin:12px 0;border:1px solid #aac5ce;border-radius:6px;background:#eef7fa;color:#173c49;font-size:14px}.daily-refresh-copy{flex:1;min-width:180px}.daily-refresh-message{display:block;font-weight:700}.daily-refresh-date{display:block;margin-top:4px}.daily-refresh-icon{width:18px;height:18px;flex:0 0 18px;border:2px solid #b6cbd3;border-top-color:#0b5c86;border-radius:50%;animation:daily-spin 1s linear infinite}.daily-refresh [hidden]{display:none!important}.daily-refresh[data-state=failed]{border-color:#bd7770;background:#fff2f0}.daily-refresh button{padding:8px 12px;min-height:40px;cursor:pointer}@keyframes daily-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.daily-refresh-icon{animation:none}}";
    document.head.appendChild(style);
    const banner = document.createElement("div");
    banner.id = "dailyRefreshStatus";
    banner.className = "daily-refresh";
    banner.setAttribute("role", "status");
    banner.setAttribute("aria-live", "polite");
    banner.innerHTML = '<span class="daily-refresh-icon" aria-hidden="true"></span><div class="daily-refresh-copy"><span class="daily-refresh-message"></span><div><span class="daily-refresh-date" style="display:inline"></span><span class="daily-refresh-contact" hidden></span></div></div><button type="button" hidden>Réessayer</button>';
    const work = document.createElement("div");
    work.className = "daily-refresh-work";
    banner.querySelector(".daily-refresh-message").after(work);
    const meta = document.querySelector(".meta");
    if (meta) meta.insertAdjacentElement("afterend", banner);
    else (document.querySelector("main") || document.body).prepend(banner);
    banner.querySelector("button").addEventListener("click", runDailyRefresh);
    renderDailyRefreshStatus();
  }

  function runDailyRefresh() {
    if (dailyRefreshPromise) return dailyRefreshPromise;
    dailyRefreshPromise = (async function () {
      dailyRefreshState = "checking";
      dailyStatusReceivedAt = 0;
      dailyWork = null;
      renderDailyRefreshStatus();
      const started = Date.now();
      let first = true;
      try {
        while (Date.now() - started < 130 * 60 * 1000) {
          const response = await fetch(DAILY_REFRESH_URL + (first ? "/refresh" : "/status"), {
            method: first ? "POST" : "GET", cache: "no-store", signal: AbortSignal.timeout(30000)
          });
          first = false;
          if (!response.ok) throw new Error("Collection service unavailable");
          const status = await response.json();
          dailyStatusReceivedAt = Date.now();
          if (status.state === "failed") throw new Error("Collection failed");
          if (status.state === "current") {
            dailyRefreshState = "loading";
            renderDailyRefreshStatus();
            const payload = await refreshReportData(false);
            if (brusselsDay(payload.generatedAt) !== brusselsDay(Date.now())) throw new Error("Published data not received");
            dailyCheckedDay = brusselsDay(Date.now());
            dailyRefreshState = "current";
            renderDailyRefreshStatus();
            return;
          }
          if (!["running", "pending", "publishing"].includes(status.state)) throw new Error("Unknown collection state");
          dailyRefreshState = status.state;
          renderDailyRefreshStatus();
          if (status.state === "running") {
            await readDailyWork(status.runId);
            renderDailyRefreshStatus();
          } else {
            dailyWork = null;
          }
          await new Promise(function (resolve) { setTimeout(resolve, 15000); });
        }
        throw new Error("Collection timeout");
      } catch (error) {
        dailyRefreshState = "failed";
        renderDailyRefreshStatus();
      }
    })().finally(function () { dailyRefreshPromise = null; });
    return dailyRefreshPromise;
  }

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && dailyCheckedDay !== brusselsDay(Date.now())) runDailyRefresh();
  });
  window.addEventListener("online", function () {
    if (dailyRefreshState === "failed") runDailyRefresh();
  });

  document.addEventListener("DOMContentLoaded", async function () {
    installDailyRefreshBanner();
    runDailyRefresh();
    loadFavoriteListingIds();
    loadNewOnlyPreference();
    injectControls();
    enhanceResponsiveTables(document);
    installRoutePreviewHandlers();
    installFavoriteHandlers();
    const pageButton = document.getElementById("installButton");
    if (pageButton) {
      pageButton.addEventListener("click", promptInstall);
    }
    registerServiceWorker().catch(function () {});
    updateInstallButtons();
    refreshReportData(false).then(function () {
      return checkForNewListings(false);
    }).catch(function () {
      checkForNewListings(false);
    });
  });

  window.VeilleImmoPwa = {
    version: APP_VERSION,
    searchMode: function () {
      return currentSearchMode;
    },
    setSearchMode: setSearchMode,
    checkForNewListings: checkForNewListings,
    refreshReportData: refreshReportData,
    hardRefreshApplication: hardRefreshApplication,
    favorites: function () {
      return Array.from(favoriteListingIds);
    },
    buildTransitRouteFromSegments: buildTransitRouteFromSegments,
    computeTransitRoute: async function (origin, dest) {
      const segments = await fetchTransitRouteSegments(origin, dest);
      return buildTransitRouteFromSegments(origin, dest, segments);
    }
  };
})();
