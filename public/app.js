(function () {
  "use strict";

  var state = {
    groups: [],
    query: "",
    category: "All",
    desktop: "all",
    sort: "newest",
    favorites: loadFavorites(),
    currentGroup: null,
    currentPart: null,
    iconQuery: "",
  };

  var els = {
    search: document.getElementById("search"),
    categories: document.getElementById("categories"),
    desktopFilter: document.getElementById("desktop-filter"),
    sort: document.getElementById("sort"),
    status: document.getElementById("status"),
    gallery: document.getElementById("gallery"),
    themeToggle: document.getElementById("theme-toggle"),
    favicon: document.getElementById("favicon"),
    detail: document.getElementById("detail"),
    detailPanel: document.getElementById("detail-panel"),
    detailIconTools: document.getElementById("detail-icon-tools"),
    detailIconSearch: document.getElementById("detail-icon-search"),
    detailIconCount: document.getElementById("detail-icon-count"),
    detailPreview: document.getElementById("detail-preview"),
    detailImage: document.getElementById("detail-image"),
    detailCategory: document.getElementById("detail-category"),
    detailTitle: document.getElementById("detail-title"),
    detailParts: document.getElementById("detail-parts"),
    detailDownload: document.getElementById("detail-download"),
    detailDownloadAll: document.getElementById("detail-download-all"),
    detailClose: document.getElementById("detail-close"),
  };

  function loadFavorites() {
    try {
      var raw = window.localStorage.getItem("wallstash-favorites");
      var list = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(list) ? list : []);
    } catch (e) {
      return new Set();
    }
  }

  function saveFavorites() {
    try {
      window.localStorage.setItem(
        "wallstash-favorites",
        JSON.stringify(Array.from(state.favorites)),
      );
    } catch (e) {
      /* storage unavailable */
    }
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatSize(bytes) {
    if (!bytes && bytes !== 0) return "";
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function desktopCount(group) {
    return group.parts.filter(function (p) { return p.kind === "desktop"; }).length;
  }

  function mobileCount(group) {
    return group.parts.filter(function (p) { return p.kind === "mobile"; }).length;
  }

  function isIconGroup(group) {
    return (
      group.type === "icon" ||
      String(group.category || "").toLowerCase() === "icon"
    );
  }

  // Icon media boxes follow each file's own dimensions so opaque icons
  // fill their card/tile/preview exactly instead of floating inside a
  // fixed-ratio frame. Unknown dimensions (some SVGs) fall back to 1:1.
  function iconRatio(part) {
    var width = Number(part && part.width);
    var height = Number(part && part.height);
    if (
      !isFinite(width) ||
      !isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      return { css: "1 / 1", value: "1" };
    }
    return { css: width + " / " + height, value: String(width / height) };
  }

  function iconRatioStyle(part) {
    var ratio = iconRatio(part);
    return (
      "--icon-ratio: " + ratio.css + "; --icon-ratio-value: " + ratio.value + ";"
    );
  }

  function badgeText(group) {
    if (isIconGroup(group)) {
      return group.parts.length + (group.parts.length === 1 ? " Icon" : " Icons");
    }
    var parts = [];
    var d = desktopCount(group);
    var m = mobileCount(group);
    if (d) parts.push(d + " Desktop");
    if (m) parts.push(m + " Mobile");
    return parts.join(" + ");
  }

  function coverPart(group) {
    if (isIconGroup(group)) return group.parts[0];
    return (
      group.parts.find(function (p) { return p.kind === "desktop"; }) ||
      group.parts[0]
    );
  }

  function visibleGroups() {
    var query = state.query.trim().toLowerCase();
    var list = state.groups.filter(function (group) {
      if (state.category === "Favorites" && !state.favorites.has(group.id)) {
        return false;
      }
      if (
        state.category !== "All" &&
        state.category !== "Favorites" &&
        group.category !== state.category
      ) {
        return false;
      }
      if (state.desktop !== "all") {
        // Icon collections only appear under "All groups" for this filter.
        if (isIconGroup(group)) return false;
        if (desktopCount(group) !== Number(state.desktop)) return false;
      }
      if (query) {
        var haystack = (
          group.name +
          " " +
          group.category +
          " " +
          group.parts
            .map(function (p) { return p.name + " " + p.label; })
            .join(" ")
        ).toLowerCase();
        if (haystack.indexOf(query) === -1) return false;
      }
      return true;
    });

    list.sort(function (a, b) {
      if (state.sort === "name") return a.name.localeCompare(b.name);
      var at = Date.parse(a.modifiedTime || a.createdTime || 0) || 0;
      var bt = Date.parse(b.modifiedTime || b.createdTime || 0) || 0;
      return bt - at;
    });
    return list;
  }

  function renderCategories() {
    var names = ["All"];
    state.groups.forEach(function (group) {
      if (names.indexOf(group.category) === -1) names.push(group.category);
    });
    names.push("Favorites");
    els.categories.innerHTML = names
      .map(function (name) {
        var active = state.category === name ? " is-active" : "";
        return (
          '<button type="button" class="pill' + active + '" data-category="' +
          escapeHtml(name) + '">' + escapeHtml(name) + "</button>"
        );
      })
      .join("");
  }

  function render() {
    renderCategories();
    var list = visibleGroups();
    if (state.groups.length === 0) {
      els.gallery.innerHTML = "";
      return;
    }
    if (list.length === 0) {
      els.status.textContent = "No wallpapers match.";
      els.gallery.innerHTML = "";
      return;
    }
    els.status.textContent = "";
    els.gallery.innerHTML = list
      .map(function (group) {
        var cover = coverPart(group);
        var iconGroup = isIconGroup(group);
        var favorite = state.favorites.has(group.id);
        return (
          '<article class="card" data-group="' + escapeHtml(group.id) + '" tabindex="0" role="button" aria-label="' + escapeHtml(group.name) + '">' +
          '<div class="card-media' + (iconGroup ? " is-icon" : "") + '"' +
          (iconGroup ? ' style="' + iconRatioStyle(cover) + '"' : "") + '>' +
          '<img src="/api/thumb/' + encodeURIComponent(cover.id) + '" alt="' + escapeHtml(group.name) + '" loading="lazy">' +
          '<span class="card-badge">' + escapeHtml(badgeText(group)) + "</span>" +
          '<button type="button" class="card-favorite' + (favorite ? " is-favorite" : "") +
          '" data-favorite="' + escapeHtml(group.id) + '" aria-label="Toggle favorite">' +
          (favorite ? "♥" : "♡") + "</button>" +
          "</div>" +
          '<div class="card-body">' +
          '<h2 class="card-title">' + escapeHtml(group.name) + "</h2>" +
          '<p class="card-meta">' + escapeHtml(group.category) + "</p>" +
          "</div></article>"
        );
      })
      .join("");
  }

  function partMeta(part) {
    var bits = [];
    if (part.width && part.height) bits.push(part.width + "×" + part.height);
    var size = formatSize(part.size);
    if (size) bits.push(size);
    return bits.join(" · ");
  }

  function selectPart(part) {
    state.currentPart = part;
    if (isIconGroup(state.currentGroup)) {
      var ratio = iconRatio(part);
      els.detailPreview.style.setProperty("--icon-ratio", ratio.css);
      els.detailPreview.style.setProperty("--icon-ratio-value", ratio.value);
    } else {
      els.detailPreview.style.removeProperty("--icon-ratio");
      els.detailPreview.style.removeProperty("--icon-ratio-value");
    }
    els.detailImage.src = "/api/thumb/" + encodeURIComponent(part.id);
    els.detailImage.alt = state.currentGroup.name + " — " + part.label;
    els.detailDownload.href = "/api/download/" + encodeURIComponent(part.id);
    Array.prototype.forEach.call(els.detailParts.children, function (button) {
      button.classList.toggle("is-active", button.dataset.part === part.id);
    });
  }

  function renderDetailParts() {
    var group = state.currentGroup;
    if (!group) return;
    if (!isIconGroup(group)) {
      els.detailParts.className = "part-list";
      els.detailParts.innerHTML = group.parts
        .map(function (part) {
          return (
            '<button type="button" class="part' +
            (state.currentPart && state.currentPart.id === part.id
              ? " is-active"
              : "") +
            '" data-part="' + escapeHtml(part.id) + '">' +
            "<span>" + escapeHtml(part.label) + "</span>" +
            "<small>" + escapeHtml(partMeta(part)) + "</small></button>"
          );
        })
        .join("");
      return;
    }
    var query = state.iconQuery.trim().toLowerCase();
    var visible = group.parts.filter(function (part) {
      if (!query) return true;
      return (
        part.name.toLowerCase().indexOf(query) !== -1 ||
        part.label.toLowerCase().indexOf(query) !== -1
      );
    });
    els.detailIconCount.textContent =
      visible.length === group.parts.length
        ? group.parts.length + (group.parts.length === 1 ? " icon" : " icons")
        : visible.length + " of " + group.parts.length + " icons";
    els.detailParts.className = "icon-grid";
    els.detailParts.innerHTML = visible.length
      ? visible
          .map(function (part) {
            return (
              '<div class="icon-tile' +
              (state.currentPart && state.currentPart.id === part.id
                ? " is-active"
                : "") +
              '" data-part="' + escapeHtml(part.id) +
              '" tabindex="0" role="button" aria-label="' +
              escapeHtml(part.label) + '">' +
              '<span class="icon-tile-media" style="' + iconRatioStyle(part) +
              '"><img src="/api/thumb/' +
              encodeURIComponent(part.id) + '" alt="' +
              escapeHtml(part.label) + '" loading="lazy"></span>' +
              '<span class="icon-tile-name">' + escapeHtml(part.name) + "</span>" +
              '<span class="icon-tile-meta">' + escapeHtml(partMeta(part)) + "</span>" +
              '<a class="icon-tile-download" href="/api/download/' +
              encodeURIComponent(part.id) + '" download>Download</a>' +
              "</div>"
            );
          })
          .join("")
      : '<p class="icon-empty">No icons match.</p>';
  }

  function openDetail(group) {
    state.currentGroup = group;
    state.iconQuery = "";
    els.detailIconSearch.value = "";
    var iconGroup = isIconGroup(group);
    els.detailPanel.classList.toggle("is-icon", iconGroup);
    els.detailIconTools.hidden = !iconGroup;
    els.detailCategory.textContent = group.category;
    els.detailTitle.textContent = group.name;
    els.detail.hidden = false;
    document.body.style.overflow = "hidden";
    state.currentPart = null;
    renderDetailParts();
    selectPart(coverPart(group));
    els.detailClose.focus();
  }
  function closeDetail() {
    els.detail.hidden = true;
    document.body.style.overflow = "";
    state.currentGroup = null;
    state.currentPart = null;
  }

  function findGroup(id) {
    return state.groups.find(function (g) { return g.id === id; });
  }

  els.gallery.addEventListener("click", function (event) {
    var favoriteButton = event.target.closest("[data-favorite]");
    if (favoriteButton) {
      event.stopPropagation();
      var id = favoriteButton.dataset.favorite;
      if (state.favorites.has(id)) state.favorites.delete(id);
      else state.favorites.add(id);
      saveFavorites();
      render();
      return;
    }
    var card = event.target.closest("[data-group]");
    if (card) {
      var group = findGroup(card.dataset.group);
      if (group) openDetail(group);
    }
  });

  els.gallery.addEventListener("keydown", function (event) {
    if (event.key !== "Enter" && event.key !== " ") return;
    var card = event.target.closest("[data-group]");
    if (card && event.target === card) {
      event.preventDefault();
      var group = findGroup(card.dataset.group);
      if (group) openDetail(group);
    }
  });

  function pickPartFromEvent(event) {
    var tile = event.target.closest("[data-part]");
    if (!tile || !state.currentGroup) return;
    var part = state.currentGroup.parts.find(function (p) {
      return p.id === tile.dataset.part;
    });
    if (part) selectPart(part);
  }

  els.detailParts.addEventListener("click", function (event) {
    if (event.target.closest("a")) return; // per-icon Download link
    pickPartFromEvent(event);
  });

  els.detailParts.addEventListener("keydown", function (event) {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.target.closest("a")) return;
    var tile = event.target.closest("[data-part]");
    if (!tile || event.target !== tile) return;
    event.preventDefault();
    pickPartFromEvent(event);
  });

  els.detailIconSearch.addEventListener("input", function () {
    state.iconQuery = els.detailIconSearch.value;
    renderDetailParts();
  });

  els.detailDownloadAll.addEventListener("click", function () {
    if (!state.currentGroup) return;
    state.currentGroup.parts.forEach(function (part, i) {
      window.setTimeout(function () {
        var link = document.createElement("a");
        link.href = "/api/download/" + encodeURIComponent(part.id);
        link.download = part.name || "";
        document.body.appendChild(link);
        link.click();
        link.remove();
      }, i * 350);
    });
  });

  els.detailClose.addEventListener("click", closeDetail);
  els.detail.addEventListener("click", function (event) {
    if (event.target.hasAttribute("data-close")) closeDetail();
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && !els.detail.hidden) closeDetail();
  });

  els.search.addEventListener("input", function () {
    state.query = els.search.value;
    render();
  });

  els.categories.addEventListener("click", function (event) {
    var button = event.target.closest("[data-category]");
    if (!button) return;
    state.category = button.dataset.category;
    render();
  });

  els.desktopFilter.addEventListener("click", function (event) {
    var button = event.target.closest("[data-desktop]");
    if (!button) return;
    state.desktop = button.dataset.desktop;
    Array.prototype.forEach.call(els.desktopFilter.children, function (child) {
      child.classList.toggle("is-active", child === button);
    });
    render();
  });

  els.sort.addEventListener("change", function () {
    state.sort = els.sort.value;
    render();
  });

  function syncThemeUi(theme) {
    els.themeToggle.setAttribute(
      "aria-pressed",
      theme === "dark" ? "true" : "false",
    );
    if (els.favicon) {
      els.favicon.setAttribute(
        "href",
        theme === "dark" ? "/favicon-dark.svg" : "/favicon.svg",
      );
    }
  }

  syncThemeUi(document.documentElement.getAttribute("data-theme"));

  els.themeToggle.addEventListener("click", function () {
    var next =
      document.documentElement.getAttribute("data-theme") === "dark"
        ? "light"
        : "dark";
    document.documentElement.setAttribute("data-theme", next);
    syncThemeUi(next);
    try {
      window.localStorage.setItem("wallstash-theme", next);
    } catch (e) {
      /* storage unavailable */
    }
  });

  function load() {
    els.status.textContent = "Loading wallpapers…";
    fetch("/api/wallpapers", { cache: "no-store" })
      .then(function (res) {
        if (res.status === 503) {
          throw new Error("not_configured");
        }
        if (!res.ok) throw new Error("load_failed");
        return res.json();
      })
      .then(function (data) {
        state.groups = Array.isArray(data.groups) ? data.groups : [];
        if (state.groups.length === 0) {
          els.status.textContent = "No wallpapers yet.";
        }
        render();
      })
      .catch(function (error) {
        state.groups = [];
        renderCategories();
        els.gallery.innerHTML = "";
        els.status.textContent =
          error && error.message === "not_configured"
            ? "Storage is not connected yet."
            : "Could not load wallpapers. Try again later.";
      });
  }

  load();
})();
