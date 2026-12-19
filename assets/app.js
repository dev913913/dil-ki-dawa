(() => {
  "use strict";

  const MAX_TEXT = 600;
  const RECENT_LIMIT = 8;
  const AVOID_LIMIT = 10; // the server keeps the last 10 of these
  const MAX_ATTEMPTS = 3; // songs to try before giving up on finding a playable one
  const SEARCH_BUDGET_MS = 30000; // stop starting new attempts after this long
  const FAV_LIMIT = 30;
  const FAV_KEY = "dkd:favs:v1";
  const CHAT_TIMEOUT_MS = 20000;
  const VIDEO_TIMEOUT_MS = 10000;
  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

  const $ = (id) => document.getElementById(id);
  const els = {
    chips: $("moodChips"),
    input: $("userInput"),
    count: $("charCount"),
    submit: $("submitBtn"),
    clear: $("clearBtn"),
    result: $("resultBlock"),
    card: $("songCard"),
    placeholder: $("placeholder"),
    placeholderText: $("placeholderText"),
    retry: $("retryBtn"),
    loading: $("loading"),
    loadingText: $("loadingText"),
    info: $("songInfo"),
    name: $("songName"),
    meta: $("songMeta"),
    why: $("songWhy"),
    care: $("careNote"),
    play: $("playBtn"),
    again: $("againBtn"),
    save: $("saveBtn"),
    share: $("shareBtn"),
    copy: $("copyBtn"),
    yt: $("ytEmbed"),
    ytStatus: $("ytStatus"),
    ytLink: $("ytLink"),
    favSection: $("favSection"),
    favList: $("favList"),
    favStatus: $("favStatus"),
    dock: $("dock"),
    dockTitle: $("dockTitle"),
    dockSub: $("dockSub"),
    dockVideo: $("dockVideo"),
    dockLink: $("dockLink"),
    dockClose: $("dockClose"),
  };

  const DEFAULT_PLACEHOLDER = "Your song awaits...";
  const DEFAULT_LOADING = "Searching the golden era...";

  // Same wording check as the server (api/_lib/song.js). Running it here too means
  // the support note still appears when the network or the server is down.
  const CARE_EN =
    /\b(suicid\w*|kill myself|end my life|end it all|want to die|wanna die|don'?t want to (live|be alive)|self[- ]?harm|hurt myself|khud ko (khatam|maar)\w*|jaan de\w*|marna chah\w*|mar jana chah\w*)\b/i;
  const CARE_HI = /(आत्महत्या|मरना चाह|मर जाना चाह|जान दे|खुद को खत्म|खुद को मार)/;
  /** True when the text contains a worrying phrase (English, Hinglish or Hindi). */
  const looksLikeCrisis = (text) => CARE_EN.test(text) || CARE_HI.test(text);

  let selectedMoods = [];
  let recentSongs = [];
  let currentSong = null;
  let currentVideoId = ""; // video found for the current song
  let currentVideoTitle = ""; // that video's own YouTube title, shown so a wrong match is easy to spot
  let inFlight = false;
  let chatController = null;
  let requestId = 0; // lets us ignore answers that arrive after Clear / a newer request
  let nowPlayingKey = ""; // saved song currently in the player ("" when it is closed)
  let findingKey = ""; // saved song whose video is being looked up

  // ── tiny safe storage helpers (storage can throw in private mode) ──
  /** Reads saved songs from this browser; returns [] if storage is empty, blocked or corrupt. */
  function loadFavs() {
    try {
      const raw = JSON.parse(localStorage.getItem(FAV_KEY) || "[]");
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((f) => f && typeof f.song === "string" && f.song)
        .slice(0, FAV_LIMIT)
        .map((f) => ({
          song: String(f.song).slice(0, 120),
          singer: String(f.singer || "").slice(0, 100),
          film: String(f.film || "").slice(0, 100),
          year: String(f.year || "").slice(0, 4),
          searchQuery: String(f.searchQuery || f.song).slice(0, 150),
          videoId: VIDEO_ID.test(String(f.videoId || "")) ? String(f.videoId) : "",
        }));
    } catch {
      return [];
    }
  }

  /** Saves favourites to this browser; returns false if storage is unavailable. */
  function storeFavs(list) {
    try {
      localStorage.setItem(FAV_KEY, JSON.stringify(list));
      return true;
    } catch {
      return false;
    }
  }

  let favs = loadFavs();
  const favKey = (s) => `${s.song}|${s.singer}`.toLowerCase();

  // ── helpers ──
  /** Singer, film and year that are present, in order. */
  function metaParts(song) {
    return [song.singer, song.film, song.year].filter(Boolean);
  }

  /** One entry for the "avoid" list: song plus singer, so the AI also varies the singers. */
  const avoidEntry = (s) => (s.singer ? `${s.song} (${s.singer})` : s.song);

  /** Builds a YouTube player iframe. Only ever called with an id that passed VIDEO_ID. */
  function buildFrame(id, title, autoplay) {
    const params = new URLSearchParams({ rel: "0", playsinline: "1" });
    if (autoplay) params.set("autoplay", "1");
    const frame = document.createElement("iframe");
    frame.src = `https://www.youtube-nocookie.com/embed/${id}?${params}`;
    frame.title = `${title} - video player`;
    frame.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
    frame.allowFullscreen = true;
    frame.referrerPolicy = "strict-origin-when-cross-origin";
    return frame;
  }

  /**
   * Looks up a video for a song. The server only answers with a video whose title
   * contains the song name. Resolves to { id, title }; id is "" when no matching video is found.
   */
  async function fetchVideo(song) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VIDEO_TIMEOUT_MS);
    try {
      const params = new URLSearchParams({ q: song.searchQuery, t: song.song, s: song.singer || "", f: song.film || "" });
      const res = await fetch(`/api/video?${params}`, { signal: controller.signal });
      const data = res.ok ? await res.json() : null;
      const id = data && typeof data.videoId === "string" ? data.videoId : "";
      if (!VIDEO_ID.test(id)) return { id: "", title: "" };
      return { id, title: typeof data.title === "string" ? data.title.slice(0, 150) : "" };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Shows or hides the support note. It lives outside the song area, so it also works on errors. */
  function setCare(on) {
    els.care.hidden = !on;
  }

  function setBusy(busy) {
    inFlight = busy;
    els.card.setAttribute("aria-busy", String(busy));
    els.again.disabled = busy;
    updateSubmitState();
  }

  /** Updates the "n / 600" counter. */
  function updateCharCount() {
    const n = els.input.value.length;
    els.count.textContent = `${n} / ${MAX_TEXT}`;
    els.count.classList.toggle("warn", n > MAX_TEXT * 0.87);
  }

  /** Enables the main button only when there is a mood or text and nothing is loading. */
  function updateSubmitState() {
    const hasInput = els.input.value.trim().length > 0 || selectedMoods.length > 0;
    els.submit.disabled = inFlight || !hasInput;
  }

  /** Shows a message in the song card (also used for errors). canRetry adds a Try again button right there. */
  function showPlaceholder(text, isError, canRetry) {
    els.placeholderText.textContent = text;
    els.placeholder.classList.toggle("is-error", Boolean(isError));
    els.retry.hidden = !canRetry;
    els.placeholder.style.display = "block";
  }

  /** Scrolls so the song box sits at the top of the screen (instantly if motion is reduced). */
  function scrollToResult() {
    const calm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    els.result.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "start" });
  }

  // ── mood chips ──
  els.chips.addEventListener("click", (e) => {
    const chip = e.target.closest(".mood-chip");
    if (!chip) return;
    const on = chip.getAttribute("aria-pressed") !== "true";
    chip.setAttribute("aria-pressed", String(on));
    chip.classList.toggle("selected", on);
    selectedMoods = [...els.chips.querySelectorAll('.mood-chip[aria-pressed="true"]')].map((c) =>
      c.textContent.trim()
    );
    updateSubmitState();
  });

  // ── find a song ──
  /** Cleans a song object from the server into the shape the page uses. */
  function normalizeSong(song) {
    return {
      song: String(song.song || ""),
      singer: String(song.singer || ""),
      film: String(song.film || ""),
      year: String(song.year || ""),
      why: String(song.why || ""),
      searchQuery: String(song.searchQuery || `${song.song} ${song.singer}`).slice(0, 150),
    };
  }

  /** Asks the server for one song. Resolves to { song, needsCare } or { error, needsCare }; never throws. */
  async function askForSong(userText) {
    chatController = new AbortController();
    const timer = setTimeout(() => chatController.abort(), CHAT_TIMEOUT_MS);
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          selectedMoods,
          userText,
          avoidSongs: recentSongs.slice(-AVOID_LIMIT),
        }),
        signal: chatController.signal,
      });

      let data = null;
      try {
        data = await res.json();
      } catch {
        /* non-JSON reply, handled below */
      }
      const needsCare = Boolean(data && data.needsCare === true);

      if (res.ok && data && data.song && typeof data.song.song === "string") {
        return { song: data.song, needsCare };
      }
      if (res.status === 429) {
        return { error: "Too many requests. Please wait a minute, then try again.", needsCare };
      }
      const msg = data && typeof data.error === "string" ? data.error : null;
      return { error: msg || "The music finder couldn't find a song right now. Please try again.", needsCare };
    } catch (err) {
      return {
        error:
          err && err.name === "AbortError"
            ? "That took too long. Please try again."
            : "Something went wrong. Please check your connection and try again.",
        needsCare: false,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Finds a song AND a video that really matches it. If no matching video turns up, the AI is asked
   * for a different song (up to MAX_ATTEMPTS). If every try fails, the box offers Try again right there.
   */
  async function findSong() {
    if (inFlight) return;

    const userText = els.input.value.trim().slice(0, MAX_TEXT);
    if (!userText && !selectedMoods.length) {
      showPlaceholder("Please share what you're feeling or pick a mood first.", true, false);
      return;
    }

    const myId = ++requestId;
    let care = looksLikeCrisis(userText);
    setCare(care);
    stopVideo();

    setBusy(true);
    els.placeholder.style.display = "none";
    els.retry.hidden = true;
    els.info.classList.remove("on");
    els.loadingText.textContent = DEFAULT_LOADING;
    els.loading.classList.add("on");
    els.card.classList.add("active");
    scrollToResult();

    const started = Date.now();
    const skipped = []; // names of songs that had no matching video this time

    try {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        if (attempt > 1) {
          if (Date.now() - started > SEARCH_BUDGET_MS) break;
          els.loadingText.textContent = `Couldn't play that one. Trying another (${attempt} of ${MAX_ATTEMPTS})...`;
        }

        const got = await askForSong(userText);
        if (myId !== requestId) return; // cleared or superseded
        if (got.needsCare && !care) {
          care = true;
          setCare(true);
        }
        if (got.error) {
          showPlaceholder(got.error, true, true);
          scrollToResult();
          return;
        }

        const song = normalizeSong(got.song);
        let video = { id: "", title: "" };
        try {
          video = await fetchVideo(song);
        } catch {
          /* network or timeout: treated as "no video found" */
        }
        if (myId !== requestId) return;

        if (video.id) {
          showSong(song, video);
          scrollToResult(); // the page was too short to scroll this far while it was still searching
          return;
        }
        skipped.push(song.song);
        recentSongs.push(avoidEntry(song)); // so the next try, and "Try another", avoid it
        recentSongs = recentSongs.slice(-RECENT_LIMIT);
      }

      const tried = skipped.map((s) => `"${s}"`).join(", ");
      showPlaceholder(
        `I found songs for this mood but couldn't find a playable video for ${tried || "them"}. Try again for new picks.`,
        true,
        true
      );
      scrollToResult();
    } finally {
      if (myId === requestId) {
        els.loading.classList.remove("on");
        setBusy(false);
      }
    }
  }

  // ── show a song (DOM only, never innerHTML, so AI text can't inject markup) ──
  /** Renders a song (already matched with a video) using DOM text only, never innerHTML. */
  function showSong(song, video) {
    currentSong = song;
    currentVideoId = video.id;
    currentVideoTitle = video.title;

    els.name.textContent = song.song;

    els.meta.textContent = "";
    metaParts(song).forEach((part, i) => {
      if (i > 0) {
        const sep = document.createElement("span");
        sep.textContent = "·";
        sep.setAttribute("aria-hidden", "true");
        els.meta.appendChild(sep);
      }
      els.meta.appendChild(document.createTextNode(part));
    });

    els.why.textContent = song.why;
    els.why.hidden = !song.why;

    recentSongs.push(avoidEntry(song));
    recentSongs = recentSongs.slice(-RECENT_LIMIT);

    els.copy.textContent = "Copy details";
    els.share.textContent = "Share";
    els.play.hidden = true;
    refreshSaveButton();
    els.ytLink.href = `https://www.youtube.com/watch?v=${video.id}`;
    rememberVideo(song, video.id);
    els.info.classList.add("on");

    if (nowPlayingKey) {
      // A saved song is playing in the player; don't interrupt it. Offer a button instead.
      els.ytStatus.textContent = "";
      els.play.hidden = false;
    } else {
      mountMain(false);
    }
  }

  // ── the player in the song card ──
  /** Removes the card player so an old video cannot keep playing out of sight. */
  function stopVideo() {
    els.yt.textContent = "";
    els.yt.hidden = true;
    els.ytStatus.textContent = "";
    els.play.hidden = !currentVideoId || !currentSong;
  }

  /** Puts the player for the current song in the card. The saved-song player closes so only one song plays. */
  function mountMain(autoplay) {
    if (!currentSong || !currentVideoId) return;
    closeDock();
    els.yt.textContent = "";
    els.yt.appendChild(buildFrame(currentVideoId, currentSong.song, autoplay));
    els.yt.hidden = false;
    els.play.hidden = true;
    els.ytStatus.textContent = currentVideoTitle ? `Video: ${currentVideoTitle}` : "";
  }

  /** If the song is already saved, keep its video id so it can play later without a new search. */
  function rememberVideo(song, id) {
    const saved = favs.find((f) => favKey(f) === favKey(song));
    if (saved && saved.videoId !== id) {
      saved.videoId = id;
      storeFavs(favs);
    }
  }

  // ── favourites ──
  /** True when this song is already in favourites. */
  function isSaved(song) {
    return favs.some((f) => favKey(f) === favKey(song));
  }

  /** Syncs the Save button label with favourites. */
  function refreshSaveButton() {
    const saved = currentSong ? isSaved(currentSong) : false;
    els.save.setAttribute("aria-pressed", String(saved));
    els.save.textContent = saved ? "♥ Saved" : "♡ Save";
  }

  /** Adds or removes the current song from favourites. */
  function toggleSave() {
    if (!currentSong) return;
    if (isSaved(currentSong)) {
      removeFav(currentSong);
      return;
    }
    favs = [
      {
        song: currentSong.song,
        singer: currentSong.singer,
        film: currentSong.film,
        year: currentSong.year,
        searchQuery: currentSong.searchQuery,
        videoId: currentVideoId,
      },
      ...favs,
    ].slice(0, FAV_LIMIT);

    if (!storeFavs(favs)) {
      els.save.textContent = "Can't save here";
      setTimeout(refreshSaveButton, 1500);
    } else {
      refreshSaveButton();
    }
    renderFavs();
  }

  /** Removes a song from favourites and closes the player if that song was playing. */
  function removeFav(song) {
    const key = favKey(song);
    favs = favs.filter((f) => favKey(f) !== key);
    storeFavs(favs);
    if (nowPlayingKey === key) closeDock();
    refreshSaveButton();
    renderFavs();
  }

  /** Redraws the saved-songs list. The player is separate, so playing music is never interrupted. */
  function renderFavs() {
    els.favList.textContent = "";
    els.favSection.hidden = favs.length === 0;

    favs.forEach((f) => {
      const key = favKey(f);
      const playing = key === nowPlayingKey;

      const li = document.createElement("li");
      li.className = "fav-item" + (playing ? " playing" : "");

      const text = document.createElement("div");
      text.className = "fav-text";
      const title = document.createElement("div");
      title.className = "fav-title";
      title.textContent = f.song;
      const sub = document.createElement("div");
      sub.className = "fav-sub";
      sub.textContent = metaParts(f).join(" · ");
      text.append(title, sub);

      const actions = document.createElement("div");
      actions.className = "fav-actions";

      const play = document.createElement("button");
      play.type = "button";
      play.className = "mini-btn";
      play.textContent = playing ? "♪ Playing" : findingKey === key ? "Finding..." : "▶ Play";
      play.disabled = playing || findingKey === key;
      play.setAttribute("aria-label", `Play ${f.song}`);
      play.addEventListener("click", () => playFav(f));

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "mini-btn";
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", `Remove ${f.song} from saved songs`);
      remove.addEventListener("click", () => removeFav(f));

      actions.append(play, remove);
      li.append(text, actions);
      els.favList.appendChild(li);
    });
  }

  // ── the player for saved songs: they play here, on the page ──
  /** Closes the saved-song player and stops the music. */
  function closeDock() {
    els.dockVideo.textContent = "";
    els.dock.hidden = true;
    document.body.classList.remove("has-dock");
    if (nowPlayingKey) {
      nowPlayingKey = "";
      renderFavs();
    }
  }

  /** Plays a saved song in the player. The card player stops so only one song plays at a time. */
  function openDock(fav, id) {
    stopVideo();
    els.dockVideo.textContent = "";
    els.dockVideo.appendChild(buildFrame(id, fav.song, true));
    els.dockTitle.textContent = fav.song;
    els.dockSub.textContent = metaParts(fav).join(" · ");
    els.dockLink.href = `https://www.youtube.com/watch?v=${id}`;
    els.dock.hidden = false;
    document.body.classList.add("has-dock");
    nowPlayingKey = favKey(fav);
    els.favStatus.textContent = "";
    renderFavs();
  }

  /** Plays a saved song; looks the video up first if it was not stored. */
  async function playFav(fav) {
    if (VIDEO_ID.test(fav.videoId)) {
      openDock(fav, fav.videoId);
      return;
    }

    const key = favKey(fav);
    findingKey = key;
    els.favStatus.textContent = "";
    renderFavs();
    try {
      const { id } = await fetchVideo(fav);
      if (!id) {
        els.favStatus.textContent = `Couldn't find a video that matches "${fav.song}". Try again in a moment.`;
        return;
      }
      fav.videoId = id;
      storeFavs(favs);
      if (favs.includes(fav)) openDock(fav, id); // skip if it was removed while we searched
    } catch {
      els.favStatus.textContent = "Couldn't reach the player. Check your connection and try again.";
    } finally {
      findingKey = "";
      renderFavs();
    }
  }

  // ── clear / copy / share ──
  /** Resets the form and result, and cancels any request still running. Saved-song music keeps playing. */
  function clearAll() {
    requestId++; // invalidates anything still in flight
    if (chatController) chatController.abort();

    els.input.value = "";
    els.chips.querySelectorAll(".mood-chip").forEach((c) => {
      c.classList.remove("selected");
      c.setAttribute("aria-pressed", "false");
    });
    selectedMoods = [];
    recentSongs = [];
    currentSong = null;
    currentVideoId = "";
    currentVideoTitle = "";

    els.info.classList.remove("on");
    els.loading.classList.remove("on");
    els.card.classList.remove("active");
    stopVideo();
    setCare(false);
    showPlaceholder(DEFAULT_PLACEHOLDER, false, false);

    setBusy(false);
    updateCharCount();
  }

  /** Shows a short message on a button, then puts the original label back. */
  function flash(button, message, original) {
    button.textContent = message;
    setTimeout(() => {
      button.textContent = original;
    }, 1400);
  }

  /** Copies "Song - Singer (Film, Year)" to the clipboard. */
  async function copySong() {
    if (!currentSong) return;
    const line = `${currentSong.song} — ${currentSong.singer || "Unknown singer"} (${currentSong.film || "Unknown film"}, ${currentSong.year || "Unknown year"})`;
    try {
      await navigator.clipboard.writeText(line);
      flash(els.copy, "Copied!", "Copy details");
    } catch {
      flash(els.copy, "Couldn't copy", "Copy details");
    }
  }

  /**
   * Shares the song. Opens the phone's share sheet when there is one, otherwise copies the text.
   * Only the song and the site address are shared, never what the person typed.
   */
  async function shareSong() {
    if (!currentSong) return;
    const song = currentSong;
    const details = [song.singer, song.film, song.year].filter(Boolean).join(", ");
    const lines = [`♪ ${song.song}${details ? ` (${details})` : ""}`, "An old Hindi song for my mood, found on Dil Ki Dawa."];
    if (currentVideoId) lines.push(`Listen: https://www.youtube.com/watch?v=${currentVideoId}`);
    const text = lines.join("\n");
    const url = `${location.origin}${location.pathname}`;
    const data = { title: "Dil Ki Dawa", text, url };

    try {
      if (navigator.share && (!navigator.canShare || navigator.canShare(data))) {
        await navigator.share(data);
        return;
      }
    } catch (err) {
      if (err && err.name === "AbortError") return; // the person closed the share sheet
    }
    try {
      await navigator.clipboard.writeText(`${text}\n${url}`);
      flash(els.share, "Copied to share!", "Share");
    } catch {
      flash(els.share, "Couldn't share", "Share");
    }
  }

  // ── wire up ──
  els.submit.addEventListener("click", findSong);
  els.retry.addEventListener("click", findSong);
  els.again.addEventListener("click", findSong);
  els.clear.addEventListener("click", clearAll);
  els.save.addEventListener("click", toggleSave);
  els.share.addEventListener("click", shareSong);
  els.copy.addEventListener("click", copySong);
  els.play.addEventListener("click", () => mountMain(true));
  els.dockClose.addEventListener("click", closeDock);

  els.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      findSong();
    }
  });
  els.input.addEventListener("input", () => {
    updateCharCount();
    updateSubmitState();
  });

  renderFavs();
  updateCharCount();
  updateSubmitState();
})();
