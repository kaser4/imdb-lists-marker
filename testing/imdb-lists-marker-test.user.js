// ==UserScript==
// @name          IMDb Lists Marker (Test)
// @description   Mark titles and people in your IMDb lists with colored badges or names
// @namespace     https://github.com/kaser4/imdb-lists-marker/tree/codex/testing
// @homepageURL   https://greasyfork.org/en/scripts/607596-imdb-lists-marker
// @copyright     2008-2024, Ricardo Mendonca Ferreira
// @license       GPL-3.0-or-later
// @version       1.79.21
// @match         https://*.imdb.com/*
// @exclude       https://*.imdb.com/images/*
// @grant         none
// @inject-into   page
// @noframes
// @run-at        document-idle
// @updateURL     none
// @downloadURL   none
// ==/UserScript==
//
// Based on IMDb 'My Movies' enhancer by Ricardo Mendonça Ferreira (AltoRetrato).
// Test build. Disable the stable script before trying this build.

(function () {
  'use strict';

  var VERSION = '1.79.1';
  var HELP_URL = 'https://greasyfork.org/en/scripts/607596-imdb-lists-marker';
  var GQL = 'https://caching.graphql.imdb.com/';
  var PAGE_SIZE = 250;
  var MAX_PAGES = 260;
  var MAX_HTML_PAGES = 220;
  var LOOKUP_BATCH_SIZE = 1024;

  var TITLES = 'Titles';
  var PEOPLE = 'People';
  var WATCHLIST = 'watchlist';
  var RATINGS = 'ratings';
  var CHECKINS = 'checkins';

  var TITLE_PATH = /^\/title\/tt0*(\d+)\/?$/;
  var NAME_PATH = /^\/name\/nm0*(\d+)\/?$/;
  var LISTS_PATH = /^\/user\/(ur\d+|p\.[a-zA-Z0-9_-]+)\/lists\/?$/;

  var customColors = {
    'Your Watchlist': 'DarkGoldenRod',
    'Your ratings': 'Green',
    'Your check-ins': 'DarkGreen'
  };
  var listOrder = ['Your Watchlist', 'Your ratings'];

  var TITLE_ITEMS = [
    'query ($id: ID!, $after: String) {',
    '  list(id: $id) {',
    '    titleListItemSearch(first: ' + PAGE_SIZE + ', after: $after) {',
    '      pageInfo { hasNextPage endCursor }',
    '      edges { title { id ratingsSummary { aggregateRating } } }',
    '    }',
    '  }',
    '}'
  ].join('\n');

  var NAME_ITEMS = [
    'query ($id: ID!, $after: String) {',
    '  list(id: $id) {',
    '    nameListItemSearch(first: ' + PAGE_SIZE + ', after: $after) {',
    '      pageInfo { hasNextPage endCursor }',
    '      edges { name { id } }',
    '    }',
    '  }',
    '}'
  ].join('\n');

  var USER_LISTS = [
    'query ($id: ID!, $after: ID) {',
    '  userListSearch(',
    '    first: ' + PAGE_SIZE + ',',
    '    after: $after,',
    '    listOwnerUserId: $id,',
    '    sort: { by: DATE_MODIFIED, order: DESC },',
    '    filter: { anyClassTypes: [LIST], anyListTypes: [TITLES, PEOPLE] }',
    '  ) {',
    '    pageInfo { hasNextPage endCursor }',
    '    edges { node { id name { originalText } listType { id } } }',
    '  }',
    '}'
  ].join('\n');

  var RATINGS_ITEMS = [
    'query ($userId: ID!, $after: String) {',
    '  userRatings(first: ' + PAGE_SIZE + ', userId: $userId, after: $after) {',
    '    pageInfo { hasNextPage endCursor }',
    '    edges {',
    '      node {',
    '        title { id ratingsSummary { aggregateRating } }',
    '        userRating { value }',
    '      }',
    '    }',
    '  }',
    '}'
  ].join('\n');

  function encodeConst(constId) {
    var match = /^(?:tt|nm)0*(\d+)$/.exec(constId || '');
    if (!match) return '';
    return parseInt(match[1], 10).toString(36);
  }

  function encodePathNumber(num) {
    return parseInt(num, 10).toString(36);
  }

  function isLoggedIn() {
    var next = document.getElementById('__NEXT_DATA__');
    if (!next || !next.textContent) return false;
    var at = next.textContent.indexOf('"isLoggedIn":');
    if (at === -1) return false;
    return next.textContent.slice(at, at + 20).indexOf('true') !== -1;
  }

  // Only the initial document can identify the viewer here. A profile, list
  // owner or link on the page may belong to someone else.
  function initialViewerId() {
    var next = document.getElementById('__NEXT_DATA__');
    if (next?.tagName !== 'SCRIPT' || next.type !== 'application/json') return '';
    var raw = next.textContent;
    if (!/"(?:loggedInUserId|currentUserId|viewer)"\s*:/.test(raw)) return '';
    var page;
    try { page = JSON.parse(raw)?.props?.pageProps; } catch (error) { return ''; }
    if (page?.isLoggedIn !== true) return '';
    var ids = [page.loggedInUserId, page.currentUserId, page.viewer?.userId, page.viewer?.id];
    var viewerId = '';
    for (var id of ids) {
      if (id === undefined) continue;
      if (typeof id !== 'string' || !/^ur\d+$/.test(id) || (viewerId && id !== viewerId)) return '';
      viewerId = id;
    }
    return viewerId;
  }

  function readListsPage() {
    var next = document.getElementById('__NEXT_DATA__');
    if (!next) return null;
    var data = JSON.parse(next.textContent);
    return listsPageInfo(data && data.props && data.props.pageProps);
  }

  function listsPageInfo(page) {
    if (!page) return null;
    var main = page.mainColumnData || {};
    var profile = main.userProfile || {};
    var name = profile.username && profile.username.text;
    return {
      isOwner: page.isLoggedIn === false ? false : page.isListOwner,
      userId: profile.userId || '',
      userName: name || ''
    };
  }

  function storageKey(userId) {
    return 'myMovies-' + userId;
  }

  // Estimate the UTF-16 size of the stored key and value, not the site's quota.
  function entryBytes(key, value) {
    return value == null ? 0 : 2 * (key.length + value.length);
  }

  function formatBytes(bytes) {
    if (bytes < 1000) return bytes + ' B';
    if (bytes < 1000000) return (bytes / 1000).toFixed(2) + ' KB';
    return (bytes / 1000000).toFixed(2) + ' MB';
  }

  // Reuse the panel's existing reads. Keep only counts, never a second list copy.
  function readLocal(key, sizes) {
    var raw = localStorage.getItem(key);
    if (sizes) sizes[key] = entryBytes(key, raw);
    return raw;
  }

  function loadStored(userId, sizes) {
    var raw = readLocal(storageKey(userId), sizes);
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.myLists)) return null;
      return parsed;
    } catch (err) {
      return null;
    }
  }

  function saveStored(userId, userName, myLists, orderIdx, status) {
    localStorage.setItem(storageKey(userId), JSON.stringify({
      version: VERSION,
      userName: userName,
      listOrder: orderIdx,
      status: status,
      myLists: myLists
    }));
    localStorage.setItem('myMovies-active-user', userId);
  }

  function clearStored(userId) {
    localStorage.removeItem(storageKey(userId));
  }

  function sessionId() {
    var parts = document.cookie ? document.cookie.split('; ') : [];
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].indexOf('session-id=') === 0) return decodeURIComponent(parts[i].slice(11));
    }
    return '';
  }

  var refreshController = null;

  async function request(url, options, read) {
    var refresh = options.signal ? null : refreshController;
    var signal = options.signal || (refresh && refresh.signal);
    for (var attempt = 0; ; attempt++) {
      if (signal && signal.aborted) throw signal.reason;
      var controller = new AbortController();
      var cancel = function () { controller.abort(signal.reason); };
      if (signal) signal.addEventListener('abort', cancel, { once: true });
      var timer = setTimeout(function () { controller.abort(); }, 25000);
      try {
        var response = await fetch(url, Object.assign({}, options, { signal: controller.signal }));
        if (!response.ok) {
          var limited = response.status === 429;
          var error = new Error(limited
            ? 'IMDb rate limit reached (HTTP 429). Refresh stopped. Saved items were kept. Try again manually later.'
            : 'HTTP ' + response.status);
          error.permanent = response.status < 500;
          // Cancel parallel requests and block fallback requests for this refresh.
          if (limited && refresh) refresh.abort(error);
          throw error;
        }
        return await read(response);
      } catch (error) {
        if (attempt >= 2 || error.permanent || (signal && signal.aborted)) throw error;
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', cancel);
      }
      await new Promise(function (resolve) { setTimeout(resolve, 1000 * Math.pow(2, attempt)); });
    }
  }

  function gql(query, variables) {
    var headers = {
      'content-type': 'application/json',
      'x-imdb-client-name': 'imdb-web-next'
    };
    var sid = sessionId();
    if (sid) headers['x-amzn-sessionid'] = sid;
    return request(GQL, {
      method: 'POST', credentials: 'include', headers: headers,
      body: JSON.stringify({ query: query, variables: variables || {} })
    }, async function (res) {
      var json = await res.json();
      if (json.errors && json.errors.length) {
        var error = new Error(firstError(json));
        error.permanent = true;
        throw error;
      }
      return json;
    });
  }

  function firstError(json) {
    return json && json.errors && json.errors[0] && json.errors[0].message || '';
  }

  async function walkPages(loadPage) {
    var after = null;
    var seen = new Set();
    var result = [];
    for (var page = 0; page < MAX_PAGES; page++) {
      var pack = await loadPage(after);
      if (!pack || !Array.isArray(pack.edges) || !pack.pageInfo) break;
      result.push(pack);
      if (pack.pageInfo.hasNextPage === false) return result;
      after = pack.pageInfo.endCursor;
      if (!after || seen.has(after)) break;
      seen.add(after);
    }
    throw new Error('Incomplete pagination');
  }

  function titleFromEdge(edge) {
    if (!edge) return null;
    var item = edge.title || edge.listItem;
    if (!item && edge.node) item = edge.node.title || edge.node.listItem;
    if (item && item.title && item.id && item.id.indexOf('tt') !== 0) item = item.title;
    if (!item || !item.id || item.id.indexOf('tt') !== 0) return null;
    return item;
  }

  function nameFromEdge(edge) {
    if (!edge) return null;
    var item = edge.name || edge.listItem;
    if (!item && edge.node) item = edge.node.name || edge.node.listItem;
    if (item && item.name && item.id && item.id.indexOf('nm') !== 0) item = item.name;
    if (!item || !item.id || item.id.indexOf('nm') !== 0) return null;
    return item;
  }

  function ownScore(edge, title) {
    var mine = title && title.userRating && title.userRating.value;
    if (!mine && edge.node && edge.node.userRating) mine = edge.node.userRating.value;
    if (!mine && edge.userRating) mine = edge.userRating.value;
    return mine || '';
  }

  function storeTitleEdges(ids, edges) {
    (edges || []).forEach(function (edge) {
      var title = titleFromEdge(edge);
      var code = title && encodeConst(title.id);
      if (!code) return;
      var rating = title.ratingsSummary && title.ratingsSummary.aggregateRating;
      var mine = ownScore(edge, title);
      ids[code] = { i: rating || '' };
      if (mine) ids[code].m = mine;
    });
  }

  function storeNameEdges(ids, edges) {
    (edges || []).forEach(function (edge) {
      var person = nameFromEdge(edge);
      var code = person && encodeConst(person.id);
      if (code && !ids[code]) ids[code] = {};
    });
  }

  function collectTitles(listId) {
    var ids = {};
    return walkPages(function (after) {
      return gql(TITLE_ITEMS, { id: listId, after: after }).then(function (json) {
        var conn = json.data && json.data.list && json.data.list.titleListItemSearch;
        if (!conn) throw new Error(firstError(json) || 'Could not read this title list');
        return conn;
      });
    }).then(function (pages) {
      pages.forEach(function (conn) { storeTitleEdges(ids, conn.edges); });
      return ids;
    });
  }

  function collectPredefined(classType, userId) {
    var query = [
      'query ($after: String) {',
      '  predefinedList(classType: ' + classType + ') {',
      '    titleListItemSearch(first: ' + PAGE_SIZE + ', after: $after) {',
      '      pageInfo { hasNextPage endCursor }',
      '      edges { title { id ratingsSummary { aggregateRating } } }',
      '    }',
      '  }',
      '}'
    ].join('\n');
    var ids = {};
    return walkPages(function (after) {
      return gql(query, { after: after }).then(function (json) {
        var list = json.data && json.data.predefinedList;
        if (!list) {
          var message = firstError(json);
          if (message) throw new Error(message);
          throw new Error('List unavailable');
        }
        if (!list.titleListItemSearch) throw new Error(firstError(json) || 'Could not read this list');
        return list.titleListItemSearch;
      });
    }).then(function (pages) {
      pages.forEach(function (conn) { storeTitleEdges(ids, conn.edges); });
      return ids;
    }).catch(function (err) {
      var paths = classType === 'CHECK_INS' ? checkinPaths(userId) : ['/list/watchlist/'];
      return collectFromPaths(paths).then(function (page) {
        if (page.hasList) return page.ids;
        throw err;
      });
    });
  }

  function checkinPaths(userId) {
    var paths = [];
    var link = document.querySelector('a[href*="/checkins"]');
    if (link) {
      try { paths.push(new URL(link.href, location.origin).pathname); } catch (err) {}
    }
    if (userId && userId.indexOf('ur') === 0) paths.push('/user/' + userId + '/checkins/');
    var replaced = location.pathname.replace(/\/lists\/?$/, '/checkins/');
    if (replaced !== location.pathname) paths.push(replaced);
    return paths.filter(function (path, index) { return paths.indexOf(path) === index; });
  }

  function listPagePath(path, page) {
    var url = new URL(path, location.origin);
    url.searchParams.set('sort', 'list_order,asc');
    url.searchParams.set('page', String(page));
    return url.pathname + url.search;
  }

  function pageOnly(path, page) {
    var url = new URL(path, location.origin);
    url.searchParams.set('page', String(page));
    return url.pathname + url.search;
  }

  function fetchHtml(path, signal) {
    return request(location.origin + path, { credentials: 'same-origin', signal: signal }, async function (res) {
      var url = new URL(res.url);
      if (url.origin !== location.origin || url.pathname.includes('/registration/signin')) {
        var error = new Error('Sign in required');
        error.permanent = true;
        throw error;
      }
      return { html: await res.text(), finalPath: url.pathname };
    });
  }

  function pageProps(html) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var script = doc.getElementById('__NEXT_DATA__');
    return script && JSON.parse(script.textContent).props.pageProps;
  }

  async function verifyOwner(userId, signal) {
    if (!/^ur\d+$/.test(userId)) throw new Error('Invalid account');
    return verifyListsRoute(userId, signal);
  }

  // Public p. URLs can refer to profiles stored under numeric ur IDs.
  // Accept that mapping only from the document for this exact route.
  function matchesListsProfile(routeId, userId) {
    return routeId === userId || (routeId.startsWith('p.') && /^ur\d+$/.test(userId));
  }

  async function verifyListsRoute(routeId, signal) {
    var loaded = await fetchHtml('/user/' + routeId + '/lists/', signal);
    var page = listsPageInfo(pageProps(loaded.html));
    if (!page || page.isOwner !== true || !matchesListsProfile(routeId, page.userId) ||
        (routeId.startsWith('p.') && LISTS_PATH.exec(loaded.finalPath)?.[1] !== routeId)) {
      throw new Error('Open your own IMDb lists page to connect this account.');
    }
    return page;
  }

  function readListPayload(path) {
    return fetchHtml(path).then(function (loaded) {
      var page = pageProps(loaded.html);
      if (!page) throw new Error('Could not read the list page');
      var main = page.mainColumnData || page;
      var list = main && (main.list || main.predefinedList);
      var titleSearch = (list && list.titleListItemSearch) || (main && main.advancedTitleSearch);
      var nameSearch = list && list.nameListItemSearch;
      var search = titleSearch || nameSearch;
      return {
        hasList: !!search,
        listId: list && list.id || '',
        hasNext: !!(search && search.pageInfo && search.pageInfo.hasNextPage),
        titleEdges: titleSearch && titleSearch.edges || [],
        nameEdges: nameSearch && nameSearch.edges || [],
        total: search && search.total || 0,
        endCursor: search && search.pageInfo && search.pageInfo.endCursor || '',
        finalPath: loaded.finalPath
      };
    });
  }

  function collectEntireList(path, options) {
    options = options || {};
    var ids = {};
    var page = 1;
    var listPath = path;
    var sawTitles = false;
    var sawPeople = false;
    var cursors = new Set();
    function finish(hasList) {
      if (options.list) {
        if (sawPeople && !sawTitles) options.list.type = PEOPLE;
        else if (sawTitles) options.list.type = TITLES;
      }
      return { ids: ids, hasList: hasList };
    }
    function step() {
      if (page > MAX_HTML_PAGES) return Promise.reject(new Error('Incomplete pagination'));
      var requestPath = page === 1 ? listPath : listPagePath(listPath, page);
      return readListPayload(requestPath).then(function (pack) {
        if (!pack.hasList && page === 1) return finish(false);
        if (!pack.hasList) throw new Error('List page missing');
        if (page === 1 && pack.finalPath) listPath = pack.finalPath;
        if (page === 1 && pack.listId && pack.listId.indexOf('ls') === 0) {
          listPath = '/list/' + pack.listId + '/';
        }
        var before = Object.keys(ids).length;
        if (pack.titleEdges.length) sawTitles = true;
        if (pack.nameEdges.length) sawPeople = true;
        storeTitleEdges(ids, pack.titleEdges);
        storeNameEdges(ids, pack.nameEdges);
        if (options.onCount) options.onCount(Object.keys(ids).length, pack.total || 0);
        var count = Object.keys(ids).length;
        if (!pack.hasNext && count >= pack.total) return finish(true);
        if (!pack.hasNext || count === before || (pack.endCursor && cursors.has(pack.endCursor))) {
          throw new Error('Incomplete list');
        }
        if (pack.endCursor) cursors.add(pack.endCursor);
        page += 1;
        return step();
      });
    }
    return step();
  }

  function collectFromPaths(paths) {
    var index = 0;
    function next() {
      if (index >= paths.length) return Promise.resolve({ ids: {}, hasList: false });
      var path = paths[index];
      index += 1;
      return collectEntireList(path).then(function (page) {
        if (page.hasList) return page;
        return next();
      }, function () {
        return next();
      });
    }
    return next();
  }

  function collectNames(listId) {
    var ids = {};
    return walkPages(function (after) {
      return gql(NAME_ITEMS, { id: listId, after: after }).then(function (json) {
        var conn = json.data && json.data.list && json.data.list.nameListItemSearch;
        if (!conn) throw new Error(firstError(json) || 'Could not read this people list');
        return conn;
      });
    }).then(function (pages) {
      pages.forEach(function (conn) {
        (conn.edges || []).forEach(function (edge) {
          var code = edge && edge.name && encodeConst(edge.name.id);
          if (code) ids[code] = {};
        });
      });
      return ids;
    });
  }

  function collectRatings(userId) {
    var ids = {};
    return walkPages(function (after) {
      return gql(RATINGS_ITEMS, { userId: userId, after: after }).then(function (json) {
        var conn = json.data && json.data.userRatings;
        if (!conn) throw new Error(firstError(json) || 'Could not read your ratings');
        return conn;
      });
    }).then(function (pages) {
      pages.forEach(function (conn) {
        (conn.edges || []).forEach(function (edge) {
          var node = edge && edge.node;
          var title = node && node.title;
          var code = title && encodeConst(title.id);
          if (!code) return;
          var mine = node.userRating && node.userRating.value;
          var imdb = title.ratingsSummary && title.ratingsSummary.aggregateRating;
          ids[code] = { m: mine || '', i: imdb || '' };
        });
      });
      return ids;
    });
  }

  function listMeta(node) {
    var typeId = node.listType && (node.listType.id || node.listType);
    var classId = node.listClass && (node.listClass.id || node.listClass);
    if (classId === 'WATCH_LIST' || classId === 'RATINGS' || classId === 'CHECK_INS') return null;
    if (typeId === 'IMAGES' || typeId === 'VIDEOS') return null;
    var name = node.id;
    if (typeof node.name === 'string') name = node.name;
    else if (node.name) name = node.name.originalText || node.name.text || node.id;
    return {
      name: name,
      id: node.id,
      private: node.isPrivate === true || node.isPublic === false || node.visibility === 'PRIVATE',
      type: typeId === 'PEOPLE' || typeId === 'NAMES' ? PEOPLE : TITLES
    };
  }

  function cleanListName(label) {
    return String(label || '')
      .replace(/^.*\b(?:for|für|para|pour|per|de)\b\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function absorbListSearch(found, seen, search) {
    (search && search.edges || []).forEach(function (edge) {
      var node = edge && (edge.node || edge.list);
      if (!node || !node.id || node.id.indexOf('ls') !== 0 || seen[node.id]) return;
      var meta = listMeta(node);
      if (!meta) return;
      seen[node.id] = true;
      found.push(meta);
    });
  }

  function listsFromDocument(doc, userId) {
    var found = [];
    var seen = {};
    var hasNext = false;
    var recognized = false;
    var script = doc.getElementById('__NEXT_DATA__');
    if (script) {
      try {
        var page = JSON.parse(script.textContent).props.pageProps;
        // Client-side navigation can leave another profile's initial data in the DOM.
        if (userId && (page.isListOwner !== true || page.mainColumnData?.userProfile?.userId !== userId)) page = {};
        var main = page.mainColumnData || {};
        var search = main.userListSearch || page.userListSearch;
        absorbListSearch(found, seen, search);
        var sections = [page];
        while (sections.length) {
          var node = sections.pop();
          if (!node || typeof node !== 'object') continue;
          if (/^ls\d+$/.test(node.id || '') && node.name && (node.listType || node.listClass)) {
            absorbListSearch(found, seen, { edges: [{ node: node }] });
            continue;
          }
          Object.values(node).forEach(function (child) {
            if (child && typeof child === 'object') sections.push(child);
          });
        }
        recognized = !!(search && Array.isArray(search.edges) && search.pageInfo);
        hasNext = !!(search && search.pageInfo && search.pageInfo.hasNextPage);
      } catch (error) {}
    }
    var mainContent = doc.querySelector('main') || doc;
    mainContent.querySelectorAll('a[href]').forEach(function (link) {
      var url;
      try { url = new URL(link.getAttribute('href'), location.origin); } catch (error) { return; }
      if (url.origin !== location.origin) return;
      var match = /^\/list\/(ls\d+)\/?$/.exec(url.pathname);
      if (!match || seen[match[1]]) return;
      var title = link.querySelector('[data-testid="list-name"]');
      var text = (title || link).textContent.trim();
      var label = link.getAttribute('aria-label');
      var name = text || cleanListName(label) || match[1];
      seen[match[1]] = true;
      var card = link.closest('li, article, [data-testid="list-card"]');
      var isPrivate = card && Array.from(card.querySelectorAll('span')).some(function (label) {
        return label.textContent.trim() === 'Private';
      });
      found.push({ id: match[1], name: name, type: TITLES, private: !!isPrivate });
    });
    return { lists: found, hasNext: hasNext, recognized: recognized };
  }

  function builtInLists() {
    return [
      { id: WATCHLIST, name: 'Your Watchlist', type: TITLES },
      { id: RATINGS, name: 'Your ratings', type: TITLES },
      { id: CHECKINS, name: 'Your check-ins', type: TITLES }
    ];
  }

  function settingsLists(visible, stored) {
    var rows = new Map();
    builtInLists().concat(visible).forEach(function (list) {
      rows.set(list.id, Object.assign({}, list, { color: listColor(list.name, list.type) }));
    });
    (stored && stored.myLists || []).forEach(function (saved) {
      var listed = rows.get(saved.id);
      rows.set(saved.id, Object.assign({}, saved, {
        name: listed && listed.name !== saved.id ? listed.name : saved.name,
        private: listed ? listed.private : saved.private
      }));
    });
    return Array.from(rows.values());
  }

  function collectListsFromSite(userId) {
    var found = [];
    var seen = {};
    var page = 1;
    var path = '/user/' + userId + '/lists/';
    function step() {
      if (page > 20) return Promise.resolve({ lists: found, complete: false });
      var request = page === 1 ? path : pageOnly(path, page);
      return fetchHtml(request).then(function (loaded) {
        if (page === 1 && loaded.finalPath) path = loaded.finalPath;
        var parsed = listsFromDocument(new DOMParser().parseFromString(loaded.html, 'text/html'));
        var before = found.length;
        parsed.lists.forEach(function (list) {
          if (seen[list.id]) return;
          seen[list.id] = true;
          found.push(list);
        });
        if (!parsed.hasNext || found.length === before) {
          return { lists: found, complete: parsed.recognized && !parsed.hasNext };
        }
        page += 1;
        return step();
      });
    }
    return step();
  }

  function fetchCustomListsGraphql(userId) {
    var found = [];
    return walkPages(function (after) {
      return gql(USER_LISTS, { id: userId, after: after }).then(function (json) {
        var conn = json.data && json.data.userListSearch;
        if (!conn) throw new Error(firstError(json) || 'Could not read your lists');
        return conn;
      });
    }).then(function (pages) {
      pages.forEach(function (conn) {
        (conn.edges || []).forEach(function (edge) {
          var node = edge && edge.node;
          if (!node || !node.id) return;
          var typeId = node.listType && node.listType.id;
          if (typeId !== 'TITLES' && typeId !== 'PEOPLE') return;
          found.push({
            name: node.name && node.name.originalText || node.id,
            id: node.id,
            type: typeId === 'PEOPLE' ? PEOPLE : TITLES
          });
        });
      });
      return found;
    });
  }

  async function fetchCustomLists(userId) {
    var live = null;
    if (listsView?.userId === userId) {
      try { live = readListsPage(); } catch (error) {}
    }
    var visible = live && live.isOwner === true && live.userId === userId ? listsFromDocument(document).lists : [];
    var parts = await Promise.all([
      collectListsFromSite(userId).catch(function () { return { lists: [], complete: false }; }),
      fetchCustomListsGraphql(userId).then(function (lists) {
        return { lists: lists, complete: true };
      }).catch(function () { return { lists: [], complete: false }; })
    ]);
    var merged = new Map();
    visible.concat(parts[0].lists, parts[1].lists).forEach(function (list) {
      var prior = merged.get(list.id);
      if (!prior || list.name !== list.id) merged.set(list.id, list);
    });
    return { lists: Array.from(merged.values()), complete: parts.some(function (part) { return part.complete; }) };
  }

  function listColor(name, type) {
    if (customColors[name]) return customColors[name];
    return type === PEOPLE ? 'DarkMagenta' : 'DarkCyan';
  }

  function orderIndexes(myLists) {
    var order = [];
    listOrder.forEach(function (name) {
      for (var i = 0; i < myLists.length; i++) {
        if (myLists[i].name === name) {
          order.push(i);
          break;
        }
      }
    });
    for (var i = 0; i < myLists.length; i++) {
      if (order.indexOf(i) === -1) order.push(i);
    }
    return order;
  }

  var BADGE_SIZES = { small: '.56em', medium: '.7em', large: '.875em' };
  var BADGE_CSS = 'display:inline-block;margin-inline:var(--imdb-mme-badge-gap,.45em 0);padding:0 .35em;border:1px solid;border-radius:.3em;font-size:var(--imdb-mme-badge-size,.7em)';

  function badgeSize(value) {
    return value === 'small' || value === 'large' ? value : 'medium';
  }

  // Preview styles stay local until the user saves.
  function applyBadgeStyle(scope, settings) {
    scope.style.setProperty('--imdb-mme-badge-size', BADGE_SIZES[badgeSize(settings.badgeSize)]);
    scope.style.setProperty('--imdb-mme-badge-gap', settings.badgePosition === 'before' ? '0 .45em' : '.45em 0');
  }

  function installPanelStyle() {
    if (document.getElementById('imdb-mme-panel-style')) return;
    var style = document.createElement('style');
    style.id = 'imdb-mme-panel-style';
    style.textContent = [
      '#imdb-mme-bar{--mme-gold:#edc34f;--mme-line:#3d3f43;--mme-muted:#bbbfc5;color:#f5f5f6;color-scheme:dark;',
      'box-sizing:border-box;background:#191a1c;border:1px solid #51545a;border-radius:8px;',
      'padding:0;margin:14px 0 18px;font:14px/1.4 system-ui,sans-serif}',
      '#imdb-mme-bar>.mme-disclosure{display:list-item;list-style-position:inside;',
      'padding:9px 14px;border:0;border-radius:8px;background:transparent;font-weight:700}',
      '#imdb-mme-bar[open]>.mme-disclosure{border-bottom:1px solid var(--mme-line);border-radius:8px 8px 0 0}',
      '#imdb-mme-bar>.mme-disclosure::marker{color:var(--mme-gold)}',
      '#imdb-mme-bar>.mme-body{padding:14px}',
      '#imdb-mme-bar [hidden]{display:none!important}',
      '#imdb-mme-bar *,#imdb-mme-bar *::before,#imdb-mme-bar *::after{box-sizing:border-box}',
      '#imdb-mme-bar .mme-header,#imdb-mme-bar .mme-controls,#imdb-mme-bar .mme-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '#imdb-mme-bar .mme-header,#imdb-mme-bar .mme-controls{justify-content:space-between}',
      '#imdb-mme-bar .mme-header{padding:2px 0 12px;border-bottom:1px solid var(--mme-line)}',
      '#imdb-mme-bar .mme-title{font-size:21px;font-weight:750;margin:0;line-height:1.2}',
      '#imdb-mme-bar .mme-controls{padding:10px 0;color:var(--mme-muted)}',
      '#imdb-mme-bar .mme-appearance{display:flex;align-items:center;flex-wrap:wrap;gap:8px 18px}',
      '#imdb-mme-bar .mme-appearance label{display:inline-flex;align-items:center}',
      '#imdb-mme-bar .mme-controls p{margin:0}#imdb-mme-bar .mme-controls select{margin-inline-start:8px}',
      '#imdb-mme-bar .mme-preview{margin:2px 0 12px;border:1px solid var(--mme-line);border-radius:6px;overflow:hidden}',
      '#imdb-mme-bar .mme-preview-head{display:flex;align-items:center;flex-wrap:wrap;gap:8px;background:#232427;padding:8px 12px}',
      '#imdb-mme-bar .mme-preview-head strong{margin-inline-end:auto}',
      '#imdb-mme-bar .mme-preview-actions{display:flex;flex-wrap:wrap;gap:8px;margin-inline-start:auto}',
      '#imdb-mme-bar .mme-save-state{color:var(--mme-gold);font-size:12px}',
      '#imdb-mme-preview{padding:14px 12px;font-size:19px;color:#202124;background:#fff;overflow-wrap:anywhere}',
      '#imdb-mme-preview.mme-dark{color:#f5f5f6;background:#101112}',
      '#imdb-mme-preview>div+div{margin-top:8px}',
      '#imdb-mme-preview .mme-sample-badge{', BADGE_CSS, ';max-width:100%}',
      '#imdb-mme-bar .mme-storage{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;padding:7px 12px;',
      'border-top:1px solid var(--mme-line);color:var(--mme-muted);font-size:12px;font-variant-numeric:tabular-nums}',
      '#imdb-mme-bar .mme-storage strong{color:#f5f5f6}#imdb-mme-bar .mme-storage span{margin-inline-start:auto}',
      '#imdb-mme-bar button,#imdb-mme-bar summary,#imdb-mme-bar select,#imdb-mme-bar input[type=number]{',
      'font:inherit;color:#f5f5f6;background:#202124;border:1px solid #62656a;border-radius:6px;',
      'padding:5px 10px;min-height:31px}',
      '#imdb-mme-bar button,#imdb-mme-bar summary,#imdb-mme-bar select{cursor:pointer}',
      '#imdb-mme-bar button:hover:not(:disabled),#imdb-mme-bar summary:hover{background:#353639}',
      '#imdb-mme-bar button:disabled{opacity:.55;cursor:default}',
      '#imdb-mme-bar button.mme-primary,#imdb-mme-bar button.mme-save{background:var(--mme-gold);color:#181406;border-color:var(--mme-gold);font-weight:700}',
      '#imdb-mme-bar button.mme-primary:hover:not(:disabled),#imdb-mme-bar button.mme-save:hover:not(:disabled){background:#f8d77c}',
      '#imdb-mme-bar :focus-visible{outline:2px solid var(--mme-gold);outline-offset:2px}',
      '#imdb-mme-bar .mme-more{position:relative}',
      '#imdb-mme-bar .mme-menu{position:absolute;z-index:5;inset-inline-end:0;top:calc(100% + 5px);',
      'min-width:190px;background:#222326;padding:5px;border:1px solid #62656a;border-radius:7px}',
      '#imdb-mme-bar .mme-menu button{display:block;width:100%;text-align:start;border-color:transparent}',
      '#imdb-mme-bar .mme-table{overflow-x:auto;border:1px solid var(--mme-line);border-radius:6px}',
      '#imdb-mme-bar .mme-row{display:grid;grid-template-columns:minmax(160px,1fr) 70px 76px 94px 94px 114px;',
      'align-items:stretch;min-width:610px}',
      '#imdb-mme-bar .mme-row+.mme-row{border-top:1px solid var(--mme-line)}',
      '#imdb-mme-bar .mme-cell{display:flex;align-items:center;justify-content:center;min-width:0;padding:8px 5px}',
      '#imdb-mme-bar .mme-cell+.mme-cell{border-inline-start:1px solid var(--mme-line)}',
      '#imdb-mme-bar .mme-list{align-items:flex-start;justify-content:center;flex-direction:column;padding-inline:12px;overflow-wrap:anywhere}',
      '#imdb-mme-bar .mme-labels{background:#292a2d;font-weight:700}',
      '#imdb-mme-bar .mme-name{font-weight:700}#imdb-mme-bar .mme-meta{font-size:12px;color:var(--mme-muted)}',
      '#imdb-mme-bar .mme-private{margin-inline-start:6px;border-radius:12px;padding:2px 6px;',
      'background:#383a3e;font-size:11px;font-weight:500;white-space:nowrap}',
      '#imdb-mme-bar input[type=color]{width:34px;height:31px;padding:2px;background:#242528;border:1px solid #62656a;border-radius:5px;cursor:pointer}',
      '#imdb-mme-bar input[type=number]{width:52px;text-align:center;padding:4px}',
      '#imdb-mme-bar input.mme-switch{appearance:none;width:36px;height:20px;cursor:pointer;border:0;',
      'border-radius:20px;background:#56585d;position:relative;margin:0;flex:none}',
      '#imdb-mme-bar input.mme-switch::before{position:absolute;content:"";width:14px;height:14px;',
      'border-radius:50%;background:#fafafa;top:3px;left:3px}',
      '#imdb-mme-bar input.mme-switch:checked{background:#c99e29}',
      '#imdb-mme-bar input.mme-switch:checked::before{left:19px}',
      '#imdb-mme-status{margin:9px 0 0;color:#ebd192;white-space:pre-wrap}'
    ].join('');
    document.head.appendChild(style);
  }

  function makeButton(label, title, onClick) {
    var button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.title = title;
    button.addEventListener('click', onClick);
    return button;
  }

  function preferences(userId, sizes) {
    try { return JSON.parse(readLocal(storageKey(userId) + '-settings', sizes)) || {}; }
    catch (error) { return {}; }
  }

  function installListsPage(page, heading) {
    var userId = page.userId;
    var bar = document.createElement('details');
    bar.id = 'imdb-mme-bar';
    installPanelStyle();
    var disclosure = document.createElement('summary');
    disclosure.className = 'mme-disclosure';
    disclosure.textContent = 'IMDb Lists Marker settings';
    var body = document.createElement('div');
    body.className = 'mme-body';
    var header = document.createElement('div');
    header.className = 'mme-header';
    var title = document.createElement('h2');
    title.className = 'mme-title';
    title.textContent = 'IMDb Lists Marker';
    var actions = document.createElement('div');
    actions.className = 'mme-actions';
    header.append(title, actions);
    var status = document.createElement('div');
    status.id = 'imdb-mme-status';
    status.hidden = true;
    status.setAttribute('role', 'status');
    var controls = document.createElement('div');
    controls.className = 'mme-controls';
    var previewBox = document.createElement('section');
    previewBox.className = 'mme-preview';
    previewBox.setAttribute('aria-label', 'Live preview');
    var previewHead = document.createElement('div');
    previewHead.className = 'mme-preview-head';
    var previewTitle = document.createElement('strong');
    previewTitle.textContent = 'Live preview';
    var saveState = document.createElement('span');
    saveState.className = 'mme-save-state';
    saveState.setAttribute('role', 'status');
    var reset = makeButton('Reset appearance', 'Preview the default appearance for all lists in this account', resetAppearance);
    var discard = makeButton('Discard', 'Discard unsaved appearance changes', function () {
      edits.clear();
      syncControls(preferences(userId));
    });
    var save = makeButton('Save changes', 'Save appearance changes', saveAppearance);
    save.className = 'mme-save';
    var previewActions = document.createElement('div');
    previewActions.className = 'mme-preview-actions';
    var saveActions = document.createElement('div');
    saveActions.className = 'mme-actions';
    saveActions.append(discard, save);
    previewActions.append(reset, saveActions);
    previewHead.append(previewTitle, saveState, previewActions);
    var preview = document.createElement('div');
    preview.id = 'imdb-mme-preview';
    var dataKey = storageKey(userId);
    var settingsKey = dataKey + '-settings';
    var refreshedKey = dataKey + '-refreshed';
    var sizes = Object.create(null);
    var projectedBytes = null;
    var usage = document.createElement('div');
    usage.className = 'mme-storage';
    usage.title = 'Estimated local size of this account’s saved lists, settings and last full refresh time (UTF-16).';
    var used = document.createElement('strong');
    var difference = document.createElement('span');
    usage.append('Storage usage', used, difference);
    previewBox.append(previewHead, preview, usage);
    var table = document.createElement('div');
    table.className = 'mme-table';
    var more = document.createElement('details');
    more.className = 'mme-more';
    var summary = document.createElement('summary');
    summary.textContent = 'More';
    var menu = document.createElement('div');
    menu.className = 'mme-menu';
    more.append(summary, menu);
    more.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') { more.open = false; summary.focus(); }
    });
    var running = false;
    var renderedStored;
    var visibleLists;
    // Keep only unsaved fields in this panel, including across list re-renders.
    var edits = new Map();
    var defaults = validSettings();
    var globalKeys = ['palette', 'badgeSize', 'badgePosition'];
    var listDefaults = { color: undefined, rank: null, colorName: false, badge: true };

    function showUsage() {
      var bytes = sizes[dataKey] + sizes[settingsKey] + sizes[refreshedKey];
      var total = (bytes ? '≈ ' : '') + formatBytes(bytes);
      var delta = projectedBytes - sizes[settingsKey];
      var change = projectedBytes == null ? '' : !delta ? 'No size change' :
        (delta > 0 ? '+' : '−') + formatBytes(Math.abs(delta)) + ' after saving';
      if (used.textContent !== total) used.textContent = total;
      if (difference.textContent !== change) difference.textContent = change;
    }

    function storageChanged(event) {
      if (event.storageArea !== localStorage) return;
      if (event.key === null) {
        // A site-wide clear has no separate settings event. Rebase pending edits.
        Object.keys(sizes).forEach(function (key) { sizes[key] = 0; });
        syncControls({});
        return;
      }
      if (!(event.key in sizes)) return;
      sizes[event.key] = entryBytes(event.key, event.newValue);
      showUsage();
    }

    function restoreUsage(event) {
      if (!event.persisted) return;
      Object.keys(sizes).forEach(function (key) { readLocal(key, sizes); });
      showUsage();
    }

    function show(message) {
      status.textContent = message;
      status.hidden = !message;
    }

    function setBusy(busy) {
      running = busy;
      cancel.hidden = !busy;
      all.disabled = resumeButton.disabled = busy;
      table.querySelectorAll('button').forEach(function (item) { item.disabled = busy; });
    }

    async function run(resume, only) {
      if (running || refreshController) return;
      setBusy(true);
      show('Checking your account…');
      try { await refreshData(page, show, resume, only); }
      catch (error) { show(error.name === 'AbortError' ? 'Cancelled. Completed lists were saved.' : error.message); }
      finally {
        setBusy(false);
        rehighlight(userId);
        if (bar.isConnected) render();
      }
    }

    function button(parent, label, callback) {
      var item = makeButton(label, label, function () {
        if (parent === menu) more.open = false;
        callback();
      });
      parent.appendChild(item);
      return item;
    }

    function validSettings(input) {
      var clean = { palette: 'auto', badgeSize: badgeSize(input?.badgeSize),
        badgePosition: input?.badgePosition === 'before' ? 'before' : 'after', lists: {} };
      if (input && ['auto', 'light', 'dark'].includes(input.palette)) clean.palette = input.palette;
      Object.entries(input && input.lists || {}).forEach(function (pair) {
        var id = pair[0], item = pair[1];
        if (!/^(ls\d+|ratings|watchlist|checkins)$/.test(id) || !item) return;
        clean.lists[id] = {
          colorName: item.colorName === true,
          badge: item.badge !== false && !(item.badge == null && item.hidden === true),
          rank: Number.isFinite(item.rank) ? item.rank : null
        };
        if (/^#[0-9a-f]{6}$/i.test(item.color)) clean.lists[id].color = item.color;
      });
      return clean;
    }

    function hasListOverrides(item) {
      return item.color != null || item.rank != null || item.colorName === true || item.badge === false;
    }

    function resetAppearance() {
      if (!bar.isConnected || currentUser !== userId) return;
      var saved = validSettings(preferences(userId, sizes));
      edits.clear();
      // Stage only customized fields. An unrelated edit from another tab can still merge.
      function restore(id, item, initial, key) {
        if (item[key] !== initial[key]) {
          edits.set(id + '.' + key, { id: id, key: key, value: initial[key], reset: true });
        }
      }
      globalKeys.forEach(function (key) { restore('', saved, defaults, key); });
      var listKeys = Object.keys(listDefaults);
      Object.keys(saved.lists).forEach(function (id) {
        listKeys.forEach(function (key) { restore(id, saved.lists[id], listDefaults, key); });
      });
      syncControls(saved);
    }

    function withEdits(saved) {
      var draft = validSettings(saved);
      edits.forEach(function (edit) {
        var target = edit.id ? (draft.lists[edit.id] ||= {}) : draft;
        target[edit.key] = edit.value;
        if (edit.id && edit.reset && !hasListOverrides(target)) delete draft.lists[edit.id];
      });
      return draft;
    }

    function savePreferences(settings, imported) {
      var clean = validSettings(settings);
      var raw = JSON.stringify(clean);
      localStorage.setItem(settingsKey, raw);
      sizes[settingsKey] = entryBytes(settingsKey, raw);
      edits.clear();
      if (!imported && syncHighlights) syncHighlights(clean);
      else startHighlight(renderedStored, clean);
      return clean;
    }

    function saveAppearance() {
      if (!edits.size || !bar.isConnected || currentUser !== userId) return;
      // Preserve unrelated changes saved by another tab while the preview was open.
      try {
        var clean = savePreferences(withEdits(preferences(userId)));
        syncControls(clean);
        saveState.textContent = 'Saved';
      } catch (error) {
        saveState.textContent = 'Could not save changes.';
      }
    }

    function render() {
      controls.replaceChildren();
      table.replaceChildren();
      var saved = validSettings(preferences(userId, sizes));
      var settings = withEdits(saved);
      var syncRows = [];
      var stored = loadStored(userId, sizes);
      renderedStored = stored;
      var rows = settingsLists(visibleLists, stored);
      // Use the same colors, priorities and badge names as real links, with
      // one synthetic entry per list. No saved titles are read while editing.
      var sample = { myLists: rows.map(function (list) {
        return { id: list.id, name: list.name, type: list.type, color: list.color, ids: { sample: {} } };
      }) };
      var hasPeople = rows.some(function (list) { return list.type === PEOPLE; });

      function updatePreview(sizeOnly, sameSize) {
        save.disabled = discard.disabled = !edits.size;
        var message = edits.size ? 'Unsaved changes' : '';
        if (saveState.textContent !== message) saveState.textContent = message;
        if (!sameSize) {
          reset.disabled = !globalKeys.some(function (key) { return settings[key] !== defaults[key]; }) &&
            !Object.values(settings.lists).some(hasListOverrides);
          // Match Save changes, including defaults for newly edited lists.
          projectedBytes = edits.size ? entryBytes(settingsKey, JSON.stringify(validSettings(withEdits(saved)))) : null;
          showUsage();
        }
        applyBadgeStyle(preview, settings);
        if (sizeOnly) return;
        var maps = buildIndex(sample, settings);
        function example(type, label) {
          var line = document.createElement('div');
          var name = document.createElement('span');
          name.textContent = label;
          line.appendChild(name);
          var rec = maps[type].get('sample');
          if (rec?.color) {
            name.style.color = rec.color;
            name.style.fontWeight = '700';
          }
          if (rec) {
            var badges = rec.lines.filter(function (item) { return item.showBadge; }).map(function (item) {
              return makeBadge(item, 'mme-sample-badge');
            });
            placeBadges(line, badges, settings.badgePosition === 'before');
          }
          return line;
        }
        var examples = [example(TITLES, 'Example title')];
        if (hasPeople) examples.push(example(PEOPLE, 'Example person'));
        preview.classList.toggle('mme-dark', darkPalette(settings.palette));
        preview.replaceChildren(...examples);
      }

      function edit(id, key, value, fallback) {
        var field = id + '.' + key;
        var original = id ? saved.lists[id]?.[key] ?? fallback : saved[key];
        // Dragging the color picker replaces one fixed-length hex color with another.
        var sameSize = key === 'color' && edits.get(field)?.value != null && value != null && value !== original;
        if (value === original) edits.delete(field);
        else edits.set(field, { id: id, key: key, value: value });
        var target = id ? settings.lists[id] : settings;
        target[key] = value;
        if (key === 'palette') syncRows.forEach(function (update) { update(); });
        updatePreview(key === 'badgeSize', sameSize);
      }

      var appearance = document.createElement('div');
      appearance.className = 'mme-appearance';
      function appearanceSelect(title, key, values) {
        var label = document.createElement('label');
        var select = document.createElement('select');
        select.setAttribute('aria-label', title);
        Object.entries(values).forEach(function (pair) { select.add(new Option(pair[1], pair[0])); });
        select.value = settings[key];
        select.onchange = function () { edit('', key, select.value); };
        label.append(title, select);
        appearance.appendChild(label);
        return select;
      }
      var palette = appearanceSelect('Color scheme', 'palette', { auto: 'auto', light: 'light', dark: 'dark' });
      var sizeSelect = appearanceSelect('Badge size', 'badgeSize', { small: 'Small', medium: 'Medium', large: 'Large' });
      var positionSelect = appearanceSelect('Badge position', 'badgePosition', { after: 'After name', before: 'Before name' });
      var last = Number(readLocal(refreshedKey, sizes));
      var date = document.createElement('p');
      date.textContent = 'Last full refresh: ' + (last ? new Date(last).toLocaleString() : 'Never');
      controls.append(date, appearance);
      var headings = document.createElement('div');
      headings.className = 'mme-row mme-labels';
      ['List', 'Color', 'Priority', 'Color name', 'Show badge', ''].forEach(function (label, index) {
        headings.appendChild(cell(label, index === 0));
      });
      table.appendChild(headings);

      function cell(content, isList) {
        var element = document.createElement('div');
        element.className = 'mme-cell' + (isList ? ' mme-list' : '');
        element.append(content);
        return element;
      }
      rows.forEach(function (list, index) {
        var row = document.createElement('div');
        row.className = 'mme-row';
        var state = stored && stored.status && stored.status[list.id];
        var detail = list.ids ? Object.keys(list.ids).length.toLocaleString() + ' items' +
          (state && state.state !== 'complete' ? ' · ' + state.state : '') :
          'List detected · Items not loaded';
        var name = document.createElement('span');
        name.className = 'mme-name';
        name.textContent = list.name;
        if (list.private) {
          var privacy = document.createElement('span');
          privacy.className = 'mme-private';
          privacy.textContent = 'Private';
          name.appendChild(privacy);
        }
        var meta = document.createElement('span');
        meta.className = 'mme-meta';
        meta.textContent = detail + (state && state.at ? ' · ' +
          new Date(state.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '');
        if (state && state.at) meta.title = new Date(state.at).toLocaleString();
        var listCell = cell(name, true);
        listCell.appendChild(meta);
        row.appendChild(listCell);
        if (state && state.error) row.title = state.error;
        var color = document.createElement('input');
        color.type = 'color';
        color.setAttribute('aria-label', list.name + ' color');
        var defaultColor = ({ DarkGoldenRod: '#b8860b', Green: '#008000', DarkGreen: '#006400',
          DarkMagenta: '#8b008b', DarkCyan: '#008b8b' })[list.color] || '#008b8b';
        function swatch() {
          var base = paletteColor(list.color, settings.palette);
          return /^#[0-9a-f]{6}$/i.test(base) ? base : defaultColor;
        }
        color.oninput = color.onchange = function () {
          var value = !saved.lists[list.id]?.color && color.value === swatch() ? undefined : color.value;
          edit(list.id, 'color', value);
        };
        var rank = document.createElement('input');
        rank.type = 'number';
        rank.min = '1';
        rank.setAttribute('aria-label', list.name + ' priority (lower first)');
        rank.oninput = rank.onchange = function () {
          var value = rank.value === '' ? null : rank.valueAsNumber;
          if (saved.lists[list.id]?.rank == null && value === index + 1) value = null;
          edit(list.id, 'rank', value, null);
        };
        function toggle(title, key) {
          var box = document.createElement('input');
          box.type = 'checkbox';
          box.className = 'mme-switch';
          box.setAttribute('role', 'switch');
          box.setAttribute('aria-label', list.name + ' ' + title);
          box.onchange = function () { edit(list.id, key, box.checked, key === 'badge'); };
          return box;
        }
        var nameSwitch = toggle('Color name', 'colorName');
        var badgeSwitch = toggle('Show badge', 'badge');
        function syncRow() {
          var item = settings.lists[list.id] || (settings.lists[list.id] = {});
          color.value = item.color || swatch();
          rank.value = item.rank == null ? index + 1 : item.rank;
          nameSwitch.checked = item.colorName === true;
          badgeSwitch.checked = item.badge !== false;
        }
        syncRow();
        syncRows.push(syncRow);
        row.append(cell(color), cell(rank), cell(nameSwitch), cell(badgeSwitch));
        var refreshList = makeButton('Refresh list', 'Refresh only ' + list.name, function () {
          run(false, list);
        });
        refreshList.setAttribute('aria-label', 'Refresh only ' + list.name);
        refreshList.disabled = running;
        row.appendChild(cell(refreshList));
        table.appendChild(row);
      });
      syncControls = function (next) {
        saved = validSettings(next);
        settings = withEdits(saved);
        palette.value = settings.palette;
        sizeSelect.value = settings.badgeSize;
        positionSelect.value = settings.badgePosition;
        syncRows.forEach(function (update) { update(); });
        updatePreview();
      };
      updatePreview();
    }

    var all = button(actions, 'Refresh all', function () { run(false); });
    all.className = 'mme-primary';
    var resumeButton = button(actions, 'Resume / retry', function () { run(true); });
    var cancel = button(actions, 'Cancel refresh', function () {
      if (refreshController) refreshController.abort(new DOMException('Cancelled', 'AbortError'));
    });
    cancel.hidden = true;
    actions.appendChild(more);
    var clear = button(menu, 'Clear highlight data', function () {
      if (refreshController || !confirm('Clear locally saved highlight data?')) return;
      clearStored(userId);
      localStorage.removeItem(refreshedKey);
      rehighlight(userId);
      render();
      show('Saved highlight data cleared.');
    });
    button(menu, 'Export backup', async function () {
      if (typeof window.showSaveFilePicker !== 'function') {
        show('Save As is unavailable here. Open IMDb in a Chromium browser tab to choose a backup location.');
        return;
      }
      var data = JSON.stringify({ format: 'imdb-lists-marker', userId: userId,
        stored: loadStored(userId), settings: preferences(userId) });
      try {
        var fileHandle = await window.showSaveFilePicker({
          suggestedName: 'imdb-lists-marker-backup.json',
          types: [{ description: 'IMDb Lists Marker backup', accept: { 'application/json': ['.json'] } }]
        });
        var writer = await fileHandle.createWritable();
        try {
          await writer.write(data);
          await writer.close();
        } catch (error) {
          try { await writer.abort(); } catch (abortError) {}
          throw error;
        }
        show('Backup saved.');
      } catch (error) {
        if (error.name !== 'AbortError') show('Could not save the backup. ' + error.message);
      }
    });
    var file = document.createElement('input');
    file.type = 'file';
    file.accept = '.json,application/json';
    file.hidden = true;
    file.onchange = async function () {
      var chosen = file.files[0];
      file.value = '';
      if (!chosen || refreshController) return;
      try {
        var backup = JSON.parse(await chosen.text());
        if (backup.format !== 'imdb-lists-marker' || backup.userId !== userId) throw new Error('Backup belongs to a different account or format.');
        var stored = backup.stored;
        if (stored !== null && (!stored || !Array.isArray(stored.myLists) || !stored.myLists.every(function (list) {
          return list && /^(ls\d+|watchlist|ratings|checkins)$/.test(list.id) &&
            typeof list.name === 'string' && [TITLES, PEOPLE].includes(list.type) &&
            list.ids && typeof list.ids === 'object' && !Array.isArray(list.ids) &&
            Object.entries(list.ids).every(function (pair) {
              return /^[a-z0-9]+$/.test(pair[0]) && pair[1] && typeof pair[1] === 'object' &&
                ['', 'number'].includes(pair[1].m === '' || pair[1].m == null ? '' : typeof pair[1].m) &&
                ['', 'number'].includes(pair[1].i === '' || pair[1].i == null ? '' : typeof pair[1].i);
            });
        }))) throw new Error('Invalid list data.');
        if (refreshController) throw new Error('Wait for the current refresh to finish.');
        if (!confirm('Import this backup and replace the saved settings and included lists?')) return;
        if (stored) {
          stored.myLists.forEach(function (list) { list.color = listColor(list.name, list.type); });
          saveStored(userId, page.userName, stored.myLists, orderIndexes(stored.myLists), {});
          renderedStored = stored;
        }
        savePreferences(backup.settings, true);
        render();
        show('Backup imported.');
      } catch (error) { show('Import failed. ' + error.message); }
    };
    button(menu, 'Import backup', function () { file.click(); });
    menu.append(clear);
    button(menu, "What's this?", function () {
      window.open(HELP_URL, '_blank', 'noopener,noreferrer');
    });
    body.append(header, controls, previewBox, table, status, file);
    bar.append(disclosure, body);
    bar.addEventListener('focusout', function (event) {
      if (more.open && event.relatedTarget && !more.contains(event.relatedTarget)) more.open = false;
    });
    heading.insertAdjacentElement('afterend', bar);

    var scanTimer;
    function renderVisibleLists() {
      if (!bar.open || !bar.isConnected) return;
      var next = listsFromDocument(document, userId).lists;
      if (JSON.stringify(next) === JSON.stringify(visibleLists)) return;
      if (!visibleLists) {
        window.addEventListener('storage', storageChanged);
        window.addEventListener('pageshow', restoreUsage);
      }
      visibleLists = next;
      render();
    }

    bar.addEventListener('toggle', function () {
      if (bar.open && bar.isConnected) {
        renderVisibleLists();
        observer.observe(document.body, {
          childList: true, subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['href']
        });
      } else {
        more.open = false;
        clearTimeout(scanTimer);
        observer.disconnect();
      }
    });
    var observer = new MutationObserver(function (changes) {
      if (!bar.open) return;
      var selector = 'a[href*="/list/ls"]';
      function hasListLink(node) {
        return node.nodeType === 1 &&
          (node.matches(selector) || node.querySelector(selector));
      }
      if (!changes.some(function (change) {
        if (bar.contains(change.target)) return false;
        if (change.type === 'attributes') {
          return hasListLink(change.target) || /\/list\/ls\d+/.test(change.oldValue || '');
        }
        return Array.from(change.addedNodes).some(hasListLink) ||
          Array.from(change.removedNodes).some(hasListLink);
      })) return;
      clearTimeout(scanTimer);
      scanTimer = setTimeout(renderVisibleLists, 150);
    });
    return {
      bar: bar,
      dispose: function () {
        clearTimeout(scanTimer);
        observer.disconnect();
        window.removeEventListener('storage', storageChanged);
        window.removeEventListener('pageshow', restoreUsage);
        syncControls = null;
        bar.remove();
      }
    };
  }

  async function refreshData(page, show, resume, only) {
    if (refreshController) throw new Error('A refresh is already running.');
    var controller = new AbortController();
    refreshController = controller;
    var signal = controller.signal;
    var lock = 'myMovies-lock-' + page.userId;
    async function run() {
      var userId = page.userId;
      await verifyOwner(userId);
      var previous = loadStored(userId) || { myLists: [], status: {} };
      var status = Object.assign({}, previous.status);
      var discovery = only ? { lists: [], complete: false } : await fetchCustomLists(userId);
      var lists = builtInLists().concat(discovery.lists);
      var old = new Map(previous.myLists.map(function (list) { return [list.id, list]; }));
      if (!discovery.complete) {
        var known = new Set(lists.map(function (list) { return list.id; }));
        previous.myLists.forEach(function (list) { if (!known.has(list.id)) lists.push(list); });
      }
      if (only && !lists.some(function (list) { return list.id === only.id; })) lists.push(only);
      lists = Array.from(new Map(lists.map(function (list) {
        return [list.id, Object.assign({}, list, {
          color: listColor(list.name, list.type), ids: (old.get(list.id) || {}).ids || {}
        })];
      })).values());
      var work = lists.filter(function (list) {
        return only ? only.id === list.id : !resume || !status[list.id] || status[list.id].state !== 'complete';
      });
      work.forEach(function (list) { status[list.id] = Object.assign({}, status[list.id], { state: 'pending' }); });
      if (!only) status.discovery = discovery.complete ? 'complete' : 'unconfirmed';
      function save() {
        if (signal.aborted) throw signal.reason;
        saveStored(userId, page.userName, lists, orderIndexes(lists), status);
      }
      save();
      for (var index = 0; index < work.length; index++) {
        var list = work[index];
        show('Loading ' + (index + 1) + '/' + work.length + '  ' + list.name);
        try {
          var ids = await loadOne(list, userId, show);
          await verifyOwner(userId);
          list.ids = ids;
          list.color = listColor(list.name, list.type);
          status[list.id] = { state: 'complete', at: Date.now() };
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          status[list.id] = Object.assign({}, status[list.id], {
            state: /incomplete/i.test(error.message) ? 'partial' : 'failed', error: error.message
          });
        }
        save();
      }
      if (only) {
        var result = status[only.id];
        show(result.state === 'complete' ? 'Refreshed ' + only.name + '.' :
          'Could not fully refresh ' + only.name + '. Previous data was kept. ' + result.error);
        return;
      }
      var complete = discovery.complete && lists.every(function (list) {
        return status[list.id] && status[list.id].state === 'complete';
      });
      if (complete) localStorage.setItem(storageKey(userId) + '-refreshed', String(Date.now()));
      show(complete ? 'Refresh complete.' : 'Refresh incomplete. Previous data was kept for unavailable lists.');
    }
    try {
      if (navigator.locks) {
        await navigator.locks.request(lock, { ifAvailable: true }, function (held) {
          if (!held) throw new Error('Refresh is running in another tab.');
          return run();
        });
      } else await run();
    } finally {
      refreshController = null;
    }
  }

  function loadOne(list, userId, show) {
    if (list.id === RATINGS) return loadRatings(userId, show);
    if (list.id === WATCHLIST) return collectPredefined('WATCH_LIST', userId);
    if (list.id === CHECKINS) return collectPredefined('CHECK_INS', userId);
    return loadCustomList(list, show);
  }

  function collectRatingsFast(userId, onCount) {
    var ids = {};
    var after = null;
    var pages = 0;
    var cursors = new Set();
    var total = 0;
    var query = [
      'query ($userId: ID!, $after: String) {',
      '  userRatings(first: 1000, userId: $userId, after: $after) {',
      '    total',
      '    pageInfo { hasNextPage endCursor }',
      '    edges {',
      '      node {',
      '        title { id ratingsSummary { aggregateRating } }',
      '        userRating { value }',
      '      }',
      '    }',
      '  }',
      '}'
    ].join('\n');
    function step() {
      if (pages >= 80) return Promise.resolve({ ids: ids, total: total, done: false });
      pages += 1;
      return gql(query, { userId: userId, after: after }).then(function (json) {
        var conn = json.data && json.data.userRatings;
        if (!conn) throw new Error(firstError(json) || 'Could not read your ratings');
        (conn.edges || []).forEach(function (edge) {
          var node = edge && edge.node;
          var title = node && node.title;
          var code = title && encodeConst(title.id);
          if (!code) return;
          var mine = node.userRating && node.userRating.value;
          var imdb = title.ratingsSummary && title.ratingsSummary.aggregateRating;
          ids[code] = { m: mine || '', i: imdb || '' };
        });
        total = conn.total || total;
        if (onCount) onCount(Object.keys(ids).length, total, ids);
        var finished = conn.pageInfo && conn.pageInfo.hasNextPage === false;
        if (finished) {
          var count = Object.keys(ids).length;
          return { ids: ids, total: total, done: (!total || count === total) && Object.keys(ids).every(function (code) { return ids[code].m; }) };
        }
        after = conn.pageInfo && conn.pageInfo.endCursor;
        if (!after || cursors.has(after)) return { ids: ids, total: total, done: false };
        cursors.add(after);
        return step();
      });
    }
    return step();
  }



  function collectRatingsPages(path, options) {
    options = options || {};
    return readListPayload(path).then(function (first) {
      var ids = {};
      if (!first.hasList) return { ids: ids, hasList: false, total: 0 };
      var listPath = first.finalPath || path;
      var pageSize = first.titleEdges.length || 250;
      storeTitleEdges(ids, first.titleEdges);
      var total = first.total || Object.keys(ids).length;
      var lastPage = Math.max(1, Math.ceil(total / pageSize));
      if (lastPage > MAX_HTML_PAGES) lastPage = MAX_HTML_PAGES;
      var seenFirst = {};
      var firstTitle = titleFromEdge(first.titleEdges[0]);
      if (firstTitle) seenFirst[firstTitle.id] = true;
      if (options.onCount) options.onCount(Object.keys(ids).length, total, ids);
      var nextPage = 2;
      var misses = 0;
      function runBatch() {
        if (nextPage > lastPage || misses >= 3) return Promise.resolve();
        var page = nextPage;
        nextPage += 1;
        return readListPayload(pageOnly(listPath, page)).then(function (pack) {
          var before = Object.keys(ids).length;
          var marker = titleFromEdge(pack.titleEdges[0]);
          if (!pack.titleEdges.length || (marker && seenFirst[marker.id] && pack.titleEdges.length)) {
            misses += 1;
            return runBatch();
          }
          misses = 0;
          if (marker) seenFirst[marker.id] = true;
          storeTitleEdges(ids, pack.titleEdges);
          if (pack.total && pack.total > total) {
            total = pack.total;
            lastPage = Math.min(MAX_HTML_PAGES, Math.max(lastPage, Math.ceil(total / pageSize)));
          }
          if (options.onCount) options.onCount(Object.keys(ids).length, total, ids);
          if (Object.keys(ids).length === before) misses += 1;
          return runBatch();
        }, function () {
          misses += 1;
          if (options.onCount) options.onCount(Object.keys(ids).length, total, ids);
          return runBatch();
        });
      }
      return runBatch().then(function () {
        return { ids: ids, hasList: true, total: total };
      });
    });
  }

  function loadCustomList(list, show) {
    return collectEntireList('/list/' + list.id + '/', {
      list: list,
      onCount: function (count, total) {
        if (show) show(list.name + '  ' + count + (total ? ' / ' + total : ''));
      }
    }).then(function (page) {
      if (page.hasList) return page.ids;
      throw new Error('List page unavailable');
    }).catch(function () {
      if (list.type === PEOPLE) return collectNames(list.id);
      return collectTitles(list.id);
    });
  }

  async function loadRatings(userId, show) {
    function note(count, total) {
      if (show) show('Your ratings  ' + count + (total ? ' / ' + total : ''));
    }
    var remote;
    try {
      remote = await collectRatingsFast(userId, note);
      if (remote.done) return remote.ids;
    } catch (error) {}
    try {
      var ratings = await collectRatings(userId);
      if ((!remote || !remote.total || Object.keys(ratings).length === remote.total) &&
          Object.keys(ratings).every(function (code) { return ratings[code].m; })) return ratings;
      throw new Error('Incomplete ratings');
    } catch (error) {
      var page = await collectRatingsPages('/user/' + userId + '/ratings/', { onCount: note });
      var ids = remote ? Object.assign({}, page.ids, remote.ids) : page.ids;
      var total = Math.max(page.total, remote && remote.total || 0);
      if (page.hasList && total && Object.keys(ids).length === total &&
          Object.keys(ids).every(function (code) { return ids[code].m; })) return ids;
      throw new Error('Incomplete ratings. Previous ratings were retained.');
    }
  }

  function buildIndex(stored, settings) {
    var options = settings.lists || {};
    var lists = stored.myLists || [];
    var order = stored.listOrder && stored.listOrder.length ? stored.listOrder : orderIndexes(lists);
    var groups = { Titles: [], People: [] };
    var layout = [];
    order.map(function (index, position) {
      var list = lists[index];
      var rank = list && (options[list.id] || {}).rank;
      return { list: list, rank: rank == null ? position + 1 : rank };
    }).sort(function (a, b) { return a.rank - b.rank; }).forEach(function (item) {
      var list = item.list;
      if (!list || !groups[list.type] || !list.ids) return;
      var display = options[list.id] || {};
      var colorName = display.colorName === true;
      var showBadge = display.badge !== false && !(display.badge == null && display.hidden === true);
      if (!colorName && !showBadge) return;
      layout.push([list.id, colorName, showBadge]);
      groups[list.type].push({
        list: list, colorName: colorName, showBadge: showBadge,
        color: display.color || paletteColor(list.color || listColor(list.name, list.type), settings.palette),
        badgeLabel: list.id === WATCHLIST ? 'Watchlist' : list.id === RATINGS ? 'Rated' : list.name
      });
    });

    function forType(type) {
      // Retain at most two batches of lookups per type, independent of saved lists.
      var recent = new Map();
      var previous;
      return { get: function (code) {
        if (!groups[type].length) return;
        if (recent.has(code)) return recent.get(code);
        if (previous && previous.has(code)) return previous.get(code);
        var rec = { type: type, code: code, color: '', lines: [], imdb: '' };
        groups[type].forEach(function (item) {
          var list = item.list;
          if (!Object.prototype.hasOwnProperty.call(list.ids, code)) return;
          var entry = list.ids[code] || {};
          var text = list.name;
          if (list.id === RATINGS && entry.m) {
            text += ': ' + entry.m;
            if (entry.i) text += ' (IMDb: ' + entry.i + ')';
          }
          if (entry.i && !rec.imdb) rec.imdb = entry.i;
          if (item.colorName && !rec.color) rec.color = item.color;
          rec.lines.push({ name: list.name, text: text, badgeLabel: item.badgeLabel,
            color: item.color, showBadge: item.showBadge });
        });
        var result = rec.lines.length ? rec : undefined;
        if (recent.size >= LOOKUP_BATCH_SIZE) {
          previous = recent;
          recent = new Map();
        }
        recent.set(code, result);
        return result;
      } };
    }

    var maps = { layout: JSON.stringify(layout) };
    maps[TITLES] = forType(TITLES);
    maps[PEOPLE] = forType(PEOPLE);
    return maps;
  }

  var painted = new Map();
  var ownBadges = new WeakSet();
  var waitingForText = new Set();

  function darkPalette(scheme) {
    return scheme === 'dark' || (scheme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  }

  function paletteColor(color, scheme) {
    var darkColors = { DarkGoldenRod: '#ffd666', Green: '#8ee49b', DarkGreen: '#9de693',
      DarkMagenta: '#f4a3f4', DarkCyan: '#75dce5' };
    return darkPalette(scheme) ? darkColors[color] || color : color;
  }

  function makeBadge(line, className) {
    var chip = document.createElement('span');
    chip.className = className;
    chip.textContent = line.badgeLabel;
    chip.style.setProperty('color', line.color, 'important');
    return chip;
  }

  // Work inward from the chosen edge so missing badges can be restored in
  // priority order without replacing the site's text, links or nested spans.
  function placeBadges(el, badges, before) {
    var neighbor = null;
    for (var i = 0; i < badges.length; i++) {
      var chip = badges[before ? i : badges.length - 1 - i];
      if (before) {
        var next = neighbor ? neighbor.nextSibling : el.firstChild;
        if (next !== chip) el.insertBefore(chip, next);
      } else if (chip.parentNode !== el || chip.nextSibling !== neighbor) {
        el.insertBefore(chip, neighbor);
      }
      neighbor = chip;
    }
  }

  function clearPaint(el) {
    var record = painted.get(el);
    if (!record) return;
    waitingForText.delete(el);
    if (el === tipTarget) hideActiveTip();
    el.classList.remove('imdb-mme-mark');
    if (record.color) el.style.setProperty('--imdb-mme-color', record.color, record.priority);
    else el.style.removeProperty('--imdb-mme-color');
    if (record.badges) record.badges.forEach(function (badge) { badge.remove(); });
    el.classList.remove('imdb-mme-colored');
    if (record.tab) el.removeAttribute('tabindex');
    painted.delete(el);
  }

  function paint(el, rec, before) {
    var prior = painted.get(el);
    // A visible badge may outlive the cached result that created it.
    if (prior && prior.rec.type === rec.type && prior.rec.code === rec.code) {
      ensureBadges(el, prior, before);
      return;
    }
    clearPaint(el);
    var record = { rec: rec, color: el.style.getPropertyValue('--imdb-mme-color'),
      priority: el.style.getPropertyPriority('--imdb-mme-color') };
    painted.set(el, record);
    el.classList.add('imdb-mme-mark');
    if (rec.color) {
      el.classList.add('imdb-mme-colored');
      el.style.setProperty('--imdb-mme-color', rec.color);
    }
    if (el.tagName === 'H1' && !el.hasAttribute('tabindex')) {
      el.tabIndex = 0;
      record.tab = true;
    }
    ensureBadges(el, record, before);
  }

  function ensureBadges(el, record, before) {
    var badges = record.badges;
    if (badges) {
      if (waitingForText.size) waitingForText.delete(el);
      if (badges.every(function (chip) { return chip.parentNode === el; })) {
        placeBadges(el, badges, before);
        return;
      }
      // Replacing innerHTML can leave copies of the original badges.
      for (var i = el.children.length - 1; i >= 0; i--) {
        var child = el.children[i];
        if (child.classList.contains('imdb-mme-badge') && !ownBadges.has(child)) {
          ownBadges.add(child);
          child.remove();
        }
      }
      if (!el.textContent.trim()) {
        // A replacement label may be filled inside a nested span on a later frame.
        if (el.tagName === 'A') waitingForText.add(el);
        return;
      }
    } else {
      if (!el.textContent.trim()) return;
      badges = record.badges = record.rec.lines.filter(function (line) { return line.showBadge; }).map(function (line) {
        var chip = makeBadge(line, 'imdb-mme-badge');
        ownBadges.add(chip);
        return chip;
      });
    }
    placeBadges(el, badges, before);
  }

  var activeTip;
  var tipFrame = null;

  function ensureTip() {
    var tip = document.getElementById('imdb-mme-tip');
    if (tip) return tip;
    tip = document.createElement('div');
    tip.id = 'imdb-mme-tip';
    tip.setAttribute('role', 'tooltip');
    tip.style.cssText = [
      'position: fixed',
      'top: 0',
      'left: 0',
      'z-index: 100000',
      'display: none',
      'max-width: min(420px, calc(100% - 36px))',
      'overflow-wrap: anywhere',
      'padding: 6px 10px',
      'background: #333',
      'color: #fff',
      'font: 12px/1.45 Verdana, sans-serif',
      'pointer-events: none'
    ].join(';');
    document.documentElement.appendChild(tip);
    return tip;
  }

  function showTip(rec, event) {
    var tip = ensureTip();
    while (tip.firstChild) tip.removeChild(tip.firstChild);

    var rated = rec.lines.some(function (line) {
      return line.name === 'Your ratings' && line.text.indexOf('IMDb:') !== -1;
    });
    if (rec.imdb && !rated) {
      var imdb = document.createElement('div');
      imdb.textContent = 'IMDb rating: ' + rec.imdb;
      tip.appendChild(imdb);
    }

    var head = document.createElement('div');
    head.style.fontWeight = '700';
    head.textContent = rec.lines.length === 1
      ? 'In your list:'
      : 'In ' + rec.lines.length + ' of your lists:';
    tip.appendChild(head);

    rec.lines.forEach(function (line) {
      var row = document.createElement('div');
      row.style.marginLeft = '12px';
      row.textContent = line.text;
      tip.appendChild(row);
    });

    tip.style.display = 'block';
    activeTip = { element: tip, x: event.clientX, y: event.clientY };
    moveTip();
    document.addEventListener('mousemove', queueTipMove, { passive: true });
    window.addEventListener('resize', queueTipMove);
  }

  function queueTipMove(event) {
    if (!activeTip) return;
    if (event.type === 'resize') activeTip.bounds = null;
    else {
      activeTip.x = event.clientX;
      activeTip.y = event.clientY;
    }
    // Use just the latest pointer position for the next browser frame.
    if (tipFrame === null) tipFrame = requestAnimationFrame(function () {
      tipFrame = null;
      moveTip();
    });
  }

  function moveTip() {
    var tip = activeTip;
    if (!tip) return;
    if (!tip.bounds) {
      var viewport = document.documentElement;
      tip.bounds = {
        width: tip.element.offsetWidth, height: tip.element.offsetHeight,
        right: viewport.clientWidth - 8, bottom: viewport.clientHeight - 8
      };
    }
    var box = tip.bounds;
    var x = tip.x + 16;
    var y = tip.y + 18;
    if (x + box.width > box.right) x = tip.x - box.width - 12;
    if (y + box.height > box.bottom) y = tip.y - box.height - 12;
    x = Math.max(8, Math.min(x, box.right - box.width));
    y = Math.max(8, Math.min(y, box.bottom - box.height));
    tip.element.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0)';
  }

  function hideTip() {
    if (!activeTip) return;
    document.removeEventListener('mousemove', queueTipMove);
    window.removeEventListener('resize', queueTipMove);
    if (tipFrame !== null) cancelAnimationFrame(tipFrame);
    tipFrame = null;
    activeTip.element.style.display = 'none';
    activeTip = null;
  }

  var tipTarget;
  var stopHighlight;
  var syncControls;
  var syncHighlights;
  var initialized = false;
  var currentUser = '';

  // The writing tab already updated itself. Other tabs only read display preferences.
  function syncAppearance() {
    if (!currentUser) return;
    var settings = preferences(currentUser);
    if (syncControls) syncControls(settings);
    if (syncHighlights) syncHighlights(settings);
  }

  function openTip(el, point) {
    if (tipTarget && tipTarget !== el) hideActiveTip();
    tipTarget = el;
    var described = (el.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
    if (!described.includes('imdb-mme-tip')) described.push('imdb-mme-tip');
    el.setAttribute('aria-describedby', described.join(' '));
    showTip(painted.get(el).rec, point);
  }

  function hideActiveTip() {
    if (tipTarget) {
      var ids = (tipTarget.getAttribute('aria-describedby') || '').split(/\s+/).filter(function (id) {
        return id && id !== 'imdb-mme-tip';
      });
      if (ids.length) tipTarget.setAttribute('aria-describedby', ids.join(' '));
      else tipTarget.removeAttribute('aria-describedby');
      tipTarget = null;
    }
    hideTip();
  }

  function initializeHighlight() {
    if (initialized) return;
    initialized = true;
    var style = document.createElement('style');
    style.textContent = '.imdb-mme-colored, h1.imdb-mme-colored > span:not(.imdb-mme-badge) {color:var(--imdb-mme-color)!important;font-weight:700!important}' +
      '.imdb-mme-badge{' + BADGE_CSS + '}';
    document.head.appendChild(style);
    document.addEventListener('mouseover', function (event) {
      var el = event.target.closest && event.target.closest('.imdb-mme-mark');
      if (painted.has(el) && el !== tipTarget) openTip(el, event);
    });
    document.addEventListener('mouseout', function (event) {
      if (tipTarget && !tipTarget.contains(event.relatedTarget)) hideActiveTip();
    });
    document.addEventListener('focusin', function (event) {
      if (!painted.has(event.target)) return;
      var rect = event.target.getBoundingClientRect();
      openTip(event.target, { clientX: rect.left, clientY: rect.bottom });
    });
    document.addEventListener('focusout', hideActiveTip);
    document.addEventListener('keydown', function (event) { if (event.key === 'Escape') hideActiveTip(); });
  }

  function startHighlight(stored, settings) {
    if (stopHighlight) {
      stopHighlight();
      stopHighlight = null;
      syncHighlights = null;
    }
    hideActiveTip();
    painted.forEach(function (_, el) { clearPaint(el); });
    if (!stored) return;
    initializeHighlight();
    applyBadgeStyle(document.documentElement, settings);
    var before = settings.badgePosition === 'before';
    var maps = buildIndex(stored, settings);
    syncHighlights = function (next) {
      applyBadgeStyle(document.documentElement, next);
      var moved = before !== (next.badgePosition === 'before');
      before = next.badgePosition === 'before';
      var previous = settings;
      settings = next;
      // Size and position changes reuse the existing index and badge nodes.
      if ((moved || previous.badgeSize !== next.badgeSize) && (previous.palette || 'auto') === (next.palette || 'auto') &&
          JSON.stringify(previous.lists || {}) === JSON.stringify(next.lists || {})) {
        if (moved) painted.forEach(function (record, el) {
          if (record.badges?.length && el.isConnected) ensureBadges(el, record, before);
        });
        return;
      }
      var updated = buildIndex(stored, next);
      if (updated.layout !== maps.layout) {
        // List order or visibility changed, so links may need different badges.
        startHighlight(stored, next);
        return;
      }
      // For color changes keep the existing nodes, hover state and observer.
      maps = updated;
      painted.forEach(function (record, el) {
        var prior = record.rec;
        var rec = maps[prior.type].get(prior.code);
        if (rec.color !== prior.color) el.style.setProperty('--imdb-mme-color', rec.color);
        if (record.badges && record.badges.length) {
          var badgeIndex = 0;
          rec.lines.forEach(function (line, index) {
            if (!line.showBadge) return;
            var chip = record.badges[badgeIndex++];
            if (line.color !== prior.lines[index].color) chip.style.setProperty('color', line.color, 'important');
          });
        }
        record.rec = rec;
        if (moved && record.badges?.length) ensureBadges(el, record, before);
      });
    };
    var heading;
    var pending = new Set();
    var checkDetached = false;
    var frame = null;
    function getRecord(path) {
      var title = TITLE_PATH.exec(path);
      var person = !title && NAME_PATH.exec(path);
      if (title) return maps[TITLES].get(encodePathNumber(title[1]));
      if (person) return maps[PEOPLE].get(encodePathNumber(person[1]));
    }
    function anchor(el) {
      var rec = el.origin === location.origin && getRecord(el.pathname);
      if (rec) paint(el, rec, before);
      else clearPaint(el);
    }
    function scan(root) {
      if (!root.isConnected) return;
      // If a container and its children arrived together, scan just the container.
      if (pending.size > 1) {
        for (var parent = root.parentElement; parent; parent = parent.parentElement) {
          if (pending.has(parent)) return;
        }
      }
      // Include marked links whose href was removed during the same batch.
      if (root.childElementCount) root.querySelectorAll('a[href], a.imdb-mme-mark').forEach(anchor);
      if (root.tagName === 'A') anchor(root);
    }
    function scheduleFlush() {
      if (frame === null) frame = requestAnimationFrame(flush);
    }
    function flush() {
      frame = null;
      if (checkDetached) {
        checkDetached = false;
        painted.forEach(function (_, el) {
          if (!el.isConnected) clearPaint(el);
        });
      }
      pending.forEach(scan);
      pending.clear();
      var next = document.querySelector('h1');
      if (heading !== next) clearPaint(heading);
      heading = next;
      var rec = getRecord(location.pathname);
      if (heading && rec) paint(heading, rec, before);
      else clearPaint(heading);
    }
    pending.add(document.body);
    var observer = new MutationObserver(function (changes) {
      var needsFlush = false;
      changes.forEach(function (change) {
        var target = change.target;
        if (target.id === 'imdb-mme-preview') return;
        var removed = change.removedNodes;
        // Ignore our own writes, but notice when IMDb removes a live badge.
        if (change.addedNodes.length === 1 && !removed.length && ownBadges.has(change.addedNodes[0])) return;
        if (removed.length === 1 && !change.addedNodes.length && ownBadges.has(removed[0])) {
          var record = painted.get(target);
          if (!record || !record.badges || !record.badges.includes(removed[0]) || removed[0].parentNode === target) return;
        }
        needsFlush = true;
        // Text and badge nodes cannot contain detached marked links.
        for (var i = 0; !checkDetached && i < removed.length; i++) {
          if (removed[i].nodeType === 1 && !ownBadges.has(removed[i])) checkDetached = true;
        }
        if (change.type === 'attributes' || (target.tagName === 'A' && painted.has(target))) {
          pending.add(target);
        } else if (waitingForText.size && change.addedNodes.length) {
          var link = target.closest('a');
          if (waitingForText.has(link)) pending.add(link);
        }
        change.addedNodes.forEach(function (node) { if (node.nodeType === 1) pending.add(node); });
      });
      if (needsFlush) scheduleFlush();
    });
    // Release the old callbacks, pending nodes and index before replacing settings.
    stopHighlight = function () {
      observer.disconnect();
      window.removeEventListener('popstate', scheduleFlush);
      if (frame !== null) cancelAnimationFrame(frame);
      pending.clear();
    };
    flush();
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
    window.addEventListener('popstate', scheduleFlush);
  }

  function rehighlight(userId) {
    if (currentUser && currentUser !== userId) return;
    currentUser = userId;
    startHighlight(loadStored(userId), preferences(userId));
  }



  window.addEventListener('storage', function (event) {
    if (currentUser && event.storageArea === localStorage &&
        event.key === storageKey(currentUser) + '-settings') syncAppearance();
  });
  window.addEventListener('pageshow', function (event) {
    if (event.persisted) syncAppearance();
  });

  // Only watch for a delayed or replaced heading while visiting a lists page.
  var listsView, startupCheck;
  var previousListsData = new WeakSet();
  function watchListsPage(routeId, initial) {
    var dataNode = null, page, panel, heading, lookup;
    var frame = null;

    function removePanel() {
      if (panel) panel.dispose();
      panel = heading = null;
    }

    function placePanel() {
      if (!page) return;
      if (!heading || !heading.isConnected) heading = document.querySelector('h1');
      if (!heading) {
        if (panel) panel.bar.remove();
        return;
      }
      if (!panel) {
        if (!document.getElementById('imdb-mme-bar')) panel = installListsPage(page, heading);
      } else if (heading.nextElementSibling !== panel.bar) {
        // A copied subtree contains the markup but none of the panel's listeners.
        if (heading.nextElementSibling?.id === panel.bar.id) heading.nextElementSibling.remove();
        heading.insertAdjacentElement('afterend', panel.bar);
      }
    }

    function connect(owner) {
      if (page && page.userId !== owner.userId) removePanel();
      page = owner;
      var userId = owner.userId;
      if (currentUser !== userId) {
        currentUser = userId;
        rehighlight(userId);
      }
      placePanel();
    }

    function checkPage() {
      if (lookup) lookup.abort();
      dataNode = document.getElementById('__NEXT_DATA__')?.firstChild;
      textObserver.disconnect();
      if (dataNode) textObserver.observe(dataNode, { characterData: true });
      var live;
      try { live = readListsPage(); } catch (error) {}
      // After in-page navigation, the bootstrap JSON can belong to a different
      // public URL. A numeric ID alone cannot connect it to the new p. route.
      var matches = live && (live.userId === routeId ||
        (initial && matchesListsProfile(routeId, live.userId)));
      if (matches && live.isOwner === true && !previousListsData.has(dataNode)) {
        connect(live);
        return;
      }
      removePanel();
      page = null;
      if ((matches && live.isOwner === false) || (live?.isOwner !== true && !isLoggedIn())) return;

      // Next.js can keep the original page's JSON after a client-side transition.
      // Check ownership once for this visit, without starting a list refresh.
      lookup = new AbortController();
      var signal = lookup.signal;
      // A startup request can be shared only until a profile has been connected.
      var pending = !currentUser && routeId === activeUser && startupCheck;
      var check = pending || verifyListsRoute(routeId, signal);
      check.then(function (owner) {
        if (!signal.aborted) connect(owner);
      }).catch(function () {});
    }

    function schedule() {
      if (frame !== null) return;
      frame = requestAnimationFrame(function () {
        frame = null;
        if (dataNode !== document.getElementById('__NEXT_DATA__')?.firstChild) checkPage();
        else placePanel();
      });
    }
    function dataChanged() {
      if (lookup) lookup.abort();
      dataNode = null;
      schedule();
    }
    var textObserver = new MutationObserver(dataChanged);
    var observer = new MutationObserver(function () {
      if (dataNode !== document.getElementById('__NEXT_DATA__')?.firstChild) dataChanged();
      else if (page && (!heading?.isConnected || heading.nextElementSibling !== panel?.bar)) schedule();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    if (initial) checkPage();
    else schedule();
    return {
      routeId: routeId,
      get userId() { return page?.userId; },
      dispose: function () {
        // A restored URL can still have the old owner's bootstrap data.
        if (dataNode) previousListsData.add(dataNode);
        observer.disconnect();
        textObserver.disconnect();
        if (frame !== null) cancelAnimationFrame(frame);
        if (lookup) lookup.abort();
        removePanel();
      }
    };
  }

  function followListsPage(initial) {
    var routeId = LISTS_PATH.exec(location.pathname)?.[1];
    if (routeId === listsView?.routeId) return;
    if (listsView) listsView.dispose();
    listsView = routeId ? watchListsPage(routeId, initial === true) : null;
  }

  if (window.navigation) {
    window.navigation.addEventListener('currententrychange', followListsPage);
  } else {
    ['pushState', 'replaceState'].forEach(function (method) {
      var original = history[method];
      history[method] = function () {
        var result = original.apply(this, arguments);
        followListsPage();
        return result;
      };
    });
  }
  window.addEventListener('popstate', followListsPage);
  window.addEventListener('pageshow', followListsPage);
  followListsPage(true);
  if (currentUser) return;
  if (!isLoggedIn()) return;
  var activeUser = localStorage.getItem('myMovies-active-user');
  if (!activeUser || activeUser === listsView?.routeId) return;
  // Check only for the key here. Read the latest list data once, after verification.
  if (!Object.prototype.hasOwnProperty.call(localStorage, storageKey(activeUser))) return;
  // This shortcut is for displaying saved badges only. Lists pages and manual
  // refreshes keep their own ownership checks, including after navigation.
  var viewerId = !listsView && initialViewerId();
  if (viewerId) {
    if (viewerId === activeUser) rehighlight(activeUser);
    return;
  }
  startupCheck = verifyOwner(activeUser);
  startupCheck.then(function () {
    if (!currentUser) rehighlight(activeUser);
  }).catch(function () {}).finally(function () { startupCheck = null; });
})();
