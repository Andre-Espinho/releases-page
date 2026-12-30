"use strict";
(() => {
  const config = window.RELEASES_CONFIG;
  const $ = (id) => document.getElementById(id);

  // Browsers keep files for a few minutes, so just after an update this script can meet an
  // older index.html. Reload once to fetch the matching one.
  if (!$("releases") || !$("group") || !$("language")) {
    let reloaded = true; // if storage is blocked, don't risk reloading forever
    try {
      reloaded = !!sessionStorage.getItem("reloaded");
      sessionStorage.setItem("reloaded", "1");
    } catch {}
    if (!reloaded) location.reload();
    else document.querySelector("main").textContent = "The page was just updated. Reload it in a few minutes.";
    return;
  }
  try {
    sessionStorage.removeItem("reloaded");
  } catch {}

  // ---------- dates (all in the visitor's local time, as YYYY-MM-DD) ----------
  const iso = (d) =>
    [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  const parse = (s) => new Date(...s.split("-").map((n, i) => (i === 1 ? n - 1 : +n)));
  const dayBefore = (s) => {
    const d = parse(s);
    d.setDate(d.getDate() - 1);
    return iso(d);
  };
  const oneMonthBefore = (s) => {
    const d = parse(s);
    const day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() - 1);
    const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, lastDay)); // 31 March goes to 28 or 29 February
    return iso(d);
  };

  // ---------- language ----------
  // Names may be variants ("American English") or, for Chinese, a spoken form.
  function inLanguage(names, wanted) {
    if (wanted === "all") return true;
    const match = wanted === "Chinese" ? /Chinese|Mandarin|Cantonese/ : new RegExp(`\\b${wanted}\\b`);
    return names.some((name) => match.test(name));
  }

  // ---------- fetching ----------
  const cache = new Map();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // TVmaze guarantees 20 calls per 10 seconds, so stay just under that.
  const recentCalls = [];
  async function tvmazeSlot() {
    for (;;) {
      const now = Date.now();
      while (recentCalls.length && now - recentCalls[0] > 10000) recentCalls.shift();
      if (recentCalls.length < 18) return void recentCalls.push(now);
      await sleep(10050 - (now - recentCalls[0]));
    }
  }

  async function getJson(url, { slot } = {}) {
    if (cache.has(url)) return cache.get(url);
    for (let attempt = 0; ; attempt++) {
      if (slot) await slot();
      const res = await fetch(url);
      if (res.status === 429 && attempt < 2) {
        await sleep(5000);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      cache.set(url, data);
      return data;
    }
  }

  // ---------- sources: each yields batches of { id, title, image, link } ----------
  const pad = (n) => String(n).padStart(2, "0");

  // [1, 2, 3, 5] becomes "e01-e03, e05"
  function episodeRanges(numbers) {
    const runs = [];
    for (const n of [...new Set(numbers)].sort((a, b) => a - b)) {
      const run = runs.at(-1);
      if (run && n === run[1] + 1) run[1] = n;
      else runs.push([n, n]);
    }
    return runs.map(([a, b]) => (a === b ? `e${pad(a)}` : `e${pad(a)}-e${pad(b)}`)).join(", ");
  }

  // One card for all the episodes of a season that a show released on the same day.
  function batchEpisodes(entries, day) {
    const batches = new Map();
    for (const { ep, show } of entries) {
      const special = ep.number == null;
      const id = special ? `special-${ep.id}` : `${show.id}-${ep.season}-${day}`;
      if (!batches.has(id)) batches.set(id, { id, show, season: ep.season, special, eps: new Map() });
      batches.get(id).eps.set(ep.id, ep); // the same episode can be in more than one list
    }
    return [...batches.values()].map(({ id, show, season, special, eps }) => {
      const list = [...eps.values()];
      return {
        id,
        day,
        title: `${show.name} s${pad(season)} ${special ? "special" : episodeRanges(list.map((ep) => ep.number))}`,
        image: show.image?.medium,
        link: (list.length === 1 && list[0].url) || show.url,
      };
    });
  }

  // Newest day first. Three lists per day: broadcast, local streaming, global streaming.
  function tvFeed(since, today, language) {
    const country = encodeURIComponent(config.country);
    let day = today;
    return async () => {
      if (day < since) return null;
      const lists = await Promise.all(
        [`schedule?country=${country}`, `schedule/web?country=${country}`, "schedule/web?country="].map(
          (path) => getJson(`https://api.tvmaze.com/${path}&date=${day}`, { slot: tvmazeSlot })
        )
      );
      const entries = lists
        .flat()
        .map((ep) => ({ ep, show: ep.show || ep._embedded?.show }))
        .filter(
          ({ show }) =>
            show && !config.hiddenTvTypes.includes(show.type) && inLanguage([show.language || ""], language)
        )
        .sort(
          (a, b) =>
            (b.show.weight || 0) - (a.show.weight || 0) ||
            a.show.id - b.show.id ||
            a.ep.season - b.ep.season
        );
      const batches = batchEpisodes(entries, day);
      day = dayBefore(day);
      return batches;
    };
  }

  // Films with an English Wikipedia article and a release dated to the exact day in range.
  // Films first shown over a year before the range are re-releases, so they are left out.
  function filmQuery(since, today) {
    const floor = parse(since);
    floor.setFullYear(floor.getFullYear() - 1);
    const at = (day) => `"${day}T00:00:00Z"^^xsd:dateTime`;
    return `
      SELECT ?film ?article ?name ?links (MIN(?day) AS ?date)
        (GROUP_CONCAT(DISTINCT ?language; separator="|") AS ?languages) WHERE {
        hint:Query hint:optimizer "None" .
        ?value wikibase:timeValue ?day . hint:Prior hint:rangeSafe true .
        FILTER(?day >= ${at(since)} && ?day <= ${at(today)})
        ?value wikibase:timePrecision 11 .
        ?release psv:P577 ?value .
        ?film p:P577 ?release ; wdt:P31 ?type .
        VALUES ?type { wd:Q11424 wd:Q24869 wd:Q202866 wd:Q29168811 wd:Q93204 wd:Q506240 }
        ?article schema:about ?film ; schema:isPartOf <https://en.wikipedia.org/> ; schema:name ?name .
        ?film wikibase:sitelinks ?links .
        FILTER NOT EXISTS { ?release wikibase:rank wikibase:DeprecatedRank }
        FILTER NOT EXISTS { ?film wdt:P577 ?early . FILTER(?early < ${at(iso(floor))}) }
        OPTIONAL { ?film wdt:P364|wdt:P407 ?spoken . ?spoken rdfs:label ?language . FILTER(LANG(?language) = "en") }
      }
      GROUP BY ?film ?article ?name ?links
      ORDER BY DESC(?date) DESC(?links)`.replace(/\s+/g, " ").trim();
  }

  // Newest first. Wikidata lists the films; Wikipedia supplies each article's lead image,
  // which for films is the poster, for up to 50 articles per call.
  function movieFeed(since, today, language) {
    let films;
    let start = 0;
    return async () => {
      if (!films) {
        const query = new URLSearchParams({ format: "json", query: filmQuery(since, today) });
        const found = (await getJson(`https://query.wikidata.org/sparql?${query}`)).results.bindings;
        films = found.filter((f) => inLanguage((f.languages?.value || "").split("|"), language));
      }
      const batch = films.slice(start, start + 50);
      if (!batch.length) return null;
      const query = new URLSearchParams({
        action: "query",
        format: "json",
        formatversion: "2",
        origin: "*",
        prop: "pageimages",
        piprop: "thumbnail",
        pithumbsize: "330",
        pilimit: "50",
        pilicense: "any", // posters are non-free images, which are skipped by default
        titles: batch.map((f) => f.name.value).join("|"),
      });
      const data = await getJson(`https://en.wikipedia.org/w/api.php?${query}`);
      if (!data.query) throw new Error("Wikipedia returned no pages");
      start += 50;
      const images = new Map(data.query.pages.map((p) => [p.title, p.thumbnail?.source]));
      return batch.map((f) => ({
        id: f.film.value,
        title: f.name.value.replace(/ \([^()]*film\)$/, ""), // "Name (2026 film)"
        image: images.get(f.name.value),
        link: f.article.value,
      }));
    };
  }

  // ---------- page ----------
  const TABS = {
    tv: { label: "TV episodes", feed: tvFeed },
    movies: { label: "Movies", feed: movieFeed },
  };
  let view; // the current tab and date; replaced whenever either changes

  function card(item) {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = item.link;
    a.target = "_blank";
    a.rel = "noopener";
    const art = document.createElement("div");
    art.className = "art";
    if (item.image) {
      const img = new Image();
      img.loading = "lazy";
      img.alt = "";
      img.onerror = () => (art.textContent = "No artwork");
      img.src = item.image;
      art.append(img);
    } else {
      art.textContent = "No artwork";
    }
    const title = document.createElement("div");
    title.className = "title";
    title.textContent = item.title;
    a.append(art, title);
    li.append(a);
    return li;
  }

  // ---------- week and month headings ----------
  const mondayOf = (day) => {
    const d = parse(day);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return iso(d);
  };
  const GROUPS = {
    week: {
      key: mondayOf,
      label(monday) {
        const thisMonday = mondayOf(iso(new Date()));
        if (monday === thisMonday) return "This week";
        if (monday === mondayOf(dayBefore(thisMonday))) return "Last week";
        const sunday = parse(monday);
        sunday.setDate(sunday.getDate() + 6);
        return new Intl.DateTimeFormat(undefined, { dateStyle: "long" }).formatRange(parse(monday), sunday);
      },
    },
    month: {
      key: (day) => day.slice(0, 7),
      label: (month) => parse(`${month}-01`).toLocaleDateString(undefined, { month: "long", year: "numeric" }),
    },
  };

  // Items arrive newest first, so a new key always starts a new section at the end.
  // Movies carry no day and share one section without a heading.
  function addItem(v, item) {
    const group = item.day && GROUPS[$("group").value];
    const key = group ? group.key(item.day) : "all";
    if (v.sectionKey !== key) {
      const section = document.createElement("section");
      if (group) {
        const heading = document.createElement("h2");
        heading.textContent = group.label(key);
        section.append(heading);
      }
      v.grid = document.createElement("ul");
      section.append(v.grid);
      $("releases").append(section);
      v.sectionKey = key;
    }
    v.grid.append(card(item));
  }

  const nearEnd = () => $("sentinel").getBoundingClientRect().top < innerHeight + 800;

  // Loads batches until the page is filled past the bottom of the window.
  async function fill() {
    const v = view;
    if (v.busy || v.done || v.failed) return;
    v.busy = true;
    $("status").textContent = "Loading releases…";
    try {
      while (nearEnd()) {
        const batch = await v.next();
        if (v !== view) return;
        if (!batch) {
          v.done = true;
          break;
        }
        for (const item of batch) {
          if (v.seen.has(item.id)) continue;
          v.seen.add(item.id);
          addItem(v, item);
        }
      }
      $("status").textContent = !v.done
        ? ""
        : v.seen.size
          ? "That's everything for these dates."
          : "Nothing was released in these dates. Try an earlier date or another language.";
    } catch {
      if (v !== view) return;
      v.failed = true;
      $("status").textContent = "Couldn't load releases. Check your connection and try again.";
      $("retry").hidden = false;
    } finally {
      v.busy = false;
    }
  }

  function render() {
    const tab = location.hash === "#movies" ? "movies" : "tv";
    const today = iso(new Date());
    const since = $("since").value;
    view = { next: TABS[tab].feed(since, today, $("language").value), seen: new Set() };

    for (const a of document.querySelectorAll("nav a")) {
      if (a.dataset.tab === tab) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    }
    const pretty = parse(since).toLocaleDateString(undefined, { dateStyle: "long" });
    $("heading").textContent = `${TABS[tab].label} released since ${pretty}`;
    document.title = tab === "tv" ? "New TV releases" : "New movie releases";
    $("releases").replaceChildren();
    $("status").textContent = "";
    $("retry").hidden = true;
    $("group-field").hidden = tab !== "tv";
    scrollTo(0, 0);

    fill();
  }

  const today = iso(new Date());
  $("since").max = today;
  $("since").value = oneMonthBefore(today);
  $("since").addEventListener("change", (e) => {
    if (e.target.checkValidity()) render();
  });
  $("group").addEventListener("change", render);
  $("language").addEventListener("change", render);
  $("retry").addEventListener("click", () => {
    $("retry").hidden = true;
    view.failed = false;
    fill();
  });
  addEventListener("hashchange", render);
  addEventListener("scroll", fill, { passive: true });
  addEventListener("resize", fill);
  render();
})();
