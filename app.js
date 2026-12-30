"use strict";
(() => {
  const config = window.RELEASES_CONFIG;
  const $ = (id) => document.getElementById(id);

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
  function episodeTitle(ep, show) {
    if (ep.number == null) return `${show.name} s${pad(ep.season)} special`;
    return `${show.name} s${pad(ep.season)} e${pad(ep.number)}`;
  }

  // Newest day first. Three lists per day: broadcast, local streaming, global streaming.
  function tvFeed(since, today) {
    const country = encodeURIComponent(config.country);
    let day = today;
    return async () => {
      if (day < since) return null;
      const lists = await Promise.all(
        [`schedule?country=${country}`, `schedule/web?country=${country}`, "schedule/web?country="].map(
          (path) => getJson(`https://api.tvmaze.com/${path}&date=${day}`, { slot: tvmazeSlot })
        )
      );
      day = dayBefore(day);
      return lists
        .flat()
        .map((ep) => ({ ep, show: ep.show || ep._embedded?.show }))
        .filter(({ show }) => show && !config.hiddenTvTypes.includes(show.type))
        .sort(
          (a, b) =>
            (b.show.weight || 0) - (a.show.weight || 0) ||
            a.show.id - b.show.id ||
            a.ep.season - b.ep.season ||
            (a.ep.number ?? Infinity) - (b.ep.number ?? Infinity)
        )
        .map(({ ep, show }) => ({
          id: ep.id,
          title: episodeTitle(ep, show),
          image: show.image?.medium,
          link: ep.url || show.url,
        }));
    };
  }

  // Films with an English Wikipedia article and a release dated to the exact day in range.
  // Films first shown over a year before the range are re-releases, so they are left out.
  function filmQuery(since, today) {
    const floor = parse(since);
    floor.setFullYear(floor.getFullYear() - 1);
    const at = (day) => `"${day}T00:00:00Z"^^xsd:dateTime`;
    return `
      SELECT ?film ?article ?name ?links (MIN(?day) AS ?date) WHERE {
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
      }
      GROUP BY ?film ?article ?name ?links
      ORDER BY DESC(?date) DESC(?links)`.replace(/\s+/g, " ").trim();
  }

  // Newest first. Wikidata lists the films; Wikipedia supplies each article's lead image,
  // which for films is the poster, for up to 50 articles per call.
  function movieFeed(since, today) {
    let films;
    let start = 0;
    return async () => {
      if (!films) {
        const query = new URLSearchParams({ format: "json", query: filmQuery(since, today) });
        films = (await getJson(`https://query.wikidata.org/sparql?${query}`)).results.bindings;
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
        const fresh = batch.filter((item) => !v.seen.has(item.id) && v.seen.add(item.id));
        $("grid").append(...fresh.map(card));
      }
      $("status").textContent = !v.done
        ? ""
        : v.seen.size
          ? "That's everything for these dates."
          : "Nothing was released in these dates. Try an earlier one.";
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
    view = { next: TABS[tab].feed(since, today), seen: new Set() };

    for (const a of document.querySelectorAll("nav a")) {
      if (a.dataset.tab === tab) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    }
    const pretty = parse(since).toLocaleDateString(undefined, { dateStyle: "long" });
    $("heading").textContent = `${TABS[tab].label} released since ${pretty}`;
    document.title = tab === "tv" ? "New TV releases" : "New movie releases";
    $("grid").replaceChildren();
    $("status").textContent = "";
    $("retry").hidden = true;
    scrollTo(0, 0);

    fill();
  }

  const today = iso(new Date());
  $("since").max = today;
  $("since").value = oneMonthBefore(today);
  $("since").addEventListener("change", (e) => {
    if (e.target.checkValidity()) render();
  });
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
