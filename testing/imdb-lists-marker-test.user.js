// ==UserScript==
// @name          IMDb Lists Marker (Test)
// @description   Mark titles and people in your IMDb lists with colored badges or names
// @namespace     https://github.com/kaser4/imdb-lists-marker/tree/codex/testing
// @homepageURL   https://greasyfork.org/en/scripts/607596-imdb-lists-marker
// @copyright     2008-2024, Ricardo Mendonca Ferreira
// @license       GPL-3.0-or-later
// @version       1.79.2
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

  var VERSION = '1.79.2';
  var HELP_URL = 'https://greasyfork.org/en/scripts/607596-imdb-lists-marker';
  var GQL = 'https://caching.graphql.imdb.com/';
  var PAGE_SIZE = 250;
  var MAX_PAGES = 260;
  var MAX_HTML_PAGES = 220;

  var TITLES = 'Titles';
  var PEOPLE = 'People';
  var WATCHLIST = 'watchlist';
  var RATINGS = 'ratings';
  var CHECKINS = 'checkins';

  var TITLE_PATH = /^\/title\/tt0*(\d+)\/?$/;
  var NAME_PATH = /^\/name\/nm0*(\d+)\/?$/;
  var LISTS_PATH = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?user\/([^/]+)\/lists\/?$/i;
  var LIST_HEADING = 'h1, [role="heading"][aria-level="1"]';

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

  function readListsPage(page) {
    if (!page) {
      var next = document.getElementById('__NEXT_DATA__');
      if (!next) return null;
      var data = JSON.parse(next.textContent);
      page = data && data.props && data.props.pageProps;
    }
    if (!page) return null;
    var main = page.mainColumnData || {};
    var profile = main.userProfile || {};
    var name = profile.username && profile.username.text;
    var route = LISTS_PATH.exec(location.pathname);
    var id = profile.userId || profile.id;
    // A URL alone never establishes ownership.
    if (!id && page.isListOwner === true && route && /^ur\d+$/.test(route[1])) id = route[1];
    return {
      isOwner: page.isListOwner === true,
      userId: id || '',
      userName: name || ''
    };
  }

  function storageKey(userId) {
    return 'myMovies-' + userId;
  }

  // Keep one parsed snapshot per document. Writes and cross-tab changes invalidate it.
  var snapshot;

  function loadStored(userId) {
    if (snapshot && snapshot.userId === userId) return snapshot.data;
    var raw = localStorage.getItem(storageKey(userId));
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.myLists)) return null;
      snapshot = { userId: userId, data: parsed };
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
    snapshot = null;
    localStorage.setItem('myMovies-active-user', userId);
  }

  function clearStored(userId) {
    localStorage.removeItem(storageKey(userId));
    snapshot = null;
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
    var signal = refreshController && refreshController.signal;
    for (var attempt = 0; ; attempt++) {
      if (signal && signal.aborted) throw signal.reason;
      var controller = new AbortController();
      var cancel = function () { controller.abort(signal.reason); };
      if (signal) signal.addEventListener('abort', cancel, { once: true });
      var timer = setTimeout(function () { controller.abort(); }, 25000);
      try {
        var response = await fetch(url, Object.assign({}, options, { signal: controller.signal }));
        if (!response.ok) {
          if (response.status === 429) {
            var limited = new Error('IMDb rate limit (HTTP 429). Stopped. Your saved data was kept. Try again manually later.');
            // Stop the entire refresh, including parallel discovery and fallback paths.
            if (signal && !signal.aborted) refreshController.abort(limited);
            throw limited;
          }
          var error = new Error('HTTP ' + response.status);
          error.permanent = response.status < 500;
          throw error;
        }
        return await read(response);
      } catch (error) {
        if (!signal || signal.aborted || attempt >= 2 || error.permanent) throw error;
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

  function fetchHtml(path) {
    return request(location.origin + path, { credentials: 'same-origin' }, async function (res) {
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

  async function verifyOwner(userId) {
    if (!/^ur\d+$/.test(userId)) throw new Error('Invalid account');
    var loaded = await fetchHtml('/user/' + userId + '/lists/');
    var page = pageProps(loaded.html);
    var profile = page && page.mainColumnData && page.mainColumnData.userProfile;
    if (!page || page.isListOwner !== true || !profile || profile.userId !== userId) {
      throw new Error('Open your own IMDb lists page to connect this account.');
    }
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

  function listsFromDocument(doc) {
    var found = [];
    var seen = {};
    var hasNext = false;
    var recognized = false;
    var script = doc.getElementById('__NEXT_DATA__');
    if (script) {
      try {
        var page = JSON.parse(script.textContent).props.pageProps;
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
    if (LISTS_PATH.test(location.pathname)) {
      try { live = readListsPage(); } catch (error) {}
    }
    var visible = live && live.isOwner && live.userId === userId ? listsFromDocument(document).lists : [];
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
      '#imdb-mme-bar .mme-controls p{margin:0}#imdb-mme-bar .mme-controls select{margin-inline-start:8px}',
      '#imdb-mme-bar button,#imdb-mme-bar summary,#imdb-mme-bar select,#imdb-mme-bar input[type=number]{',
      'font:inherit;color:#f5f5f6;background:#202124;border:1px solid #62656a;border-radius:6px;',
      'padding:5px 10px;min-height:31px}',
      '#imdb-mme-bar button,#imdb-mme-bar summary,#imdb-mme-bar select{cursor:pointer}',
      '#imdb-mme-bar button:hover:not(:disabled),#imdb-mme-bar summary:hover{background:#353639}',
      '#imdb-mme-bar button:disabled{opacity:.55;cursor:default}',
      '#imdb-mme-bar button.mme-primary{background:var(--mme-gold);color:#181406;border-color:var(--mme-gold);font-weight:700}',
      '#imdb-mme-bar button.mme-primary:hover:not(:disabled){background:#f8d77c}',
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

  function preferences(userId) {
    try { return JSON.parse(localStorage.getItem(storageKey(userId) + '-settings')) || {}; }
    catch (error) { return {}; }
  }

  function installListsPage(page, heading) {
    if (!heading || document.getElementById('imdb-mme-bar')) return;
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
    var visibleLists;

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
        if (bar.isConnected && currentUser === userId) {
          rehighlight(userId);
          render();
        }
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
      var clean = { palette: 'auto', lists: {} };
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

    function savePreferences(settings) {
      var clean = validSettings(settings);
      localStorage.setItem(storageKey(userId) + '-settings', JSON.stringify(clean));
      startHighlight(loadStored(userId), clean);
    }

    function render() {
      controls.replaceChildren();
      table.replaceChildren();
      var settings = validSettings(preferences(userId));
      var stored = loadStored(userId);
      var palette = document.createElement('select');
      palette.setAttribute('aria-label', 'Color scheme');
      ['auto', 'light', 'dark'].forEach(function (value) { palette.add(new Option(value, value)); });
      palette.value = settings.palette;
      palette.onchange = function () { settings.palette = palette.value; savePreferences(settings); };
      var paletteLabel = document.createElement('label');
      paletteLabel.append('Color scheme ', palette);
      var last = Number(localStorage.getItem(storageKey(userId) + '-refreshed'));
      var date = document.createElement('p');
      date.textContent = 'Last full refresh: ' + (last ? new Date(last).toLocaleString() : 'Never');
      controls.append(date, paletteLabel);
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
      settingsLists(visibleLists, stored).forEach(function (list, index) {
        var row = document.createElement('div');
        row.className = 'mme-row';
        var item = settings.lists[list.id] || (settings.lists[list.id] = {});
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
        color.value = item.color || ({ DarkGoldenRod: '#b8860b', Green: '#008000', DarkGreen: '#006400',
          DarkMagenta: '#8b008b', DarkCyan: '#008b8b' })[list.color] || '#008b8b';
        color.onchange = function () { item.color = color.value; savePreferences(settings); };
        var rank = document.createElement('input');
        rank.type = 'number';
        rank.min = '1';
        rank.value = item.rank == null ? index + 1 : item.rank;
        rank.setAttribute('aria-label', list.name + ' priority (lower first)');
        rank.onchange = function () { item.rank = rank.value === '' ? null : rank.valueAsNumber; savePreferences(settings); };
        function toggle(title, key, checked) {
          var box = document.createElement('input');
          box.type = 'checkbox';
          box.className = 'mme-switch';
          box.setAttribute('role', 'switch');
          box.checked = checked;
          box.setAttribute('aria-label', list.name + ' ' + title);
          box.onchange = function () { item[key] = box.checked; savePreferences(settings); };
          return box;
        }
        row.append(cell(color), cell(rank), cell(toggle('Color name', 'colorName', item.colorName === true)),
          cell(toggle('Show badge', 'badge', item.badge !== false)));
        var refreshList = makeButton('Refresh list', 'Refresh only ' + list.name, function () {
          run(false, list);
        });
        refreshList.setAttribute('aria-label', 'Refresh only ' + list.name);
        refreshList.disabled = running;
        row.appendChild(cell(refreshList));
        table.appendChild(row);
      });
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
      localStorage.removeItem(storageKey(userId) + '-refreshed');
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
        }
        savePreferences(backup.settings);
        render();
        show('Backup imported.');
      } catch (error) { show('Import failed. ' + error.message); }
    };
    button(menu, 'Import backup', function () { file.click(); });
    menu.append(clear);
    button(menu, "What's this?", function () {
      window.open(HELP_URL, '_blank', 'noopener,noreferrer');
    });
    body.append(header, controls, table, status, file);
    bar.append(disclosure, body);
    bar.addEventListener('focusout', function (event) {
      if (more.open && event.relatedTarget && !more.contains(event.relatedTarget)) more.open = false;
    });
    heading.insertAdjacentElement('afterend', bar);

    var scanTimer;
    function renderVisibleLists() {
      if (!bar.open) return;
      var next = listsFromDocument(document).lists;
      if (JSON.stringify(next) === JSON.stringify(visibleLists)) return;
      visibleLists = next;
      render();
    }

    bar.addEventListener('toggle', function () {
      if (bar.open && bar.isConnected) {
        renderVisibleLists();
        observer.observe(document.querySelector('main') || document.body, {
          childList: true, subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['href']
        });
      } else {
        more.open = false;
        clearTimeout(scanTimer);
        observer.disconnect();
      }
    });
    var observer = new MutationObserver(function (changes) {
      if (!bar.isConnected || !LISTS_PATH.test(location.pathname) || currentUser !== userId) {
        clearTimeout(scanTimer);
        observer.disconnect();
        return;
      }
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
    return { bar: bar, userId: userId, heading: heading, remove: function () {
      clearTimeout(scanTimer);
      observer.disconnect();
      bar.remove();
    } };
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
    var count = 0;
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
          if (!Object.prototype.hasOwnProperty.call(ids, code)) count++;
          ids[code] = { m: mine || '', i: imdb || '' };
        });
        total = conn.total || total;
        if (onCount) onCount(count, total, ids);
        var finished = conn.pageInfo && conn.pageInfo.hasNextPage === false;
        if (finished) {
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
    var order = Array.isArray(stored.listOrder) && stored.listOrder.length ? stored.listOrder : orderIndexes(lists);
    var groups = { Titles: [], People: [] };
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
      groups[list.type].push({
        list: list, colorName: colorName, showBadge: showBadge,
        color: display.color || paletteColor(list.color || listColor(list.name, list.type), settings.palette),
        badgeLabel: list.id === WATCHLIST ? 'Watchlist' : list.id === RATINGS ? 'Rated' : list.name
      });
    });

    function forType(type) {
      var memo = new Map();
      return { get: function (code) {
        if (memo.has(code)) return memo.get(code);
        var rec = { color: '', lines: [], imdb: '' };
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
        if (memo.size >= 4096) memo.clear();
        memo.set(code, result);
        return result;
      } };
    }

    var maps = {};
    maps[TITLES] = forType(TITLES);
    maps[PEOPLE] = forType(PEOPLE);
    return maps;
  }

  var painted = new Map();

  function paletteColor(color, scheme) {
    var dark = scheme === 'dark' || (scheme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
    var darkColors = { DarkGoldenRod: '#ffd666', Green: '#8ee49b', DarkGreen: '#9de693',
      DarkMagenta: '#f4a3f4', DarkCyan: '#75dce5' };
    return dark ? darkColors[color] || color : color;
  }

  function clearPaint(el) {
    var record = painted.get(el);
    if (!record) return;
    if (el === tipTarget) hideActiveTip();
    el.classList.remove('imdb-mme-mark');
    if (record.color) el.style.setProperty('--imdb-mme-color', record.color, record.priority);
    else el.style.removeProperty('--imdb-mme-color');
    if (record.badges) record.badges.forEach(function (badge) { badge.remove(); });
    el.classList.remove('imdb-mme-colored');
    if (record.tab) el.removeAttribute('tabindex');
    painted.delete(el);
  }

  function paint(el, rec) {
    var prior = painted.get(el);
    if (prior && prior.rec === rec && prior.badges &&
        prior.badges.every(function (chip) { return chip.parentNode === el; })) return;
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
    if (el.textContent.trim()) {
      record.badges = rec.lines.filter(function (line) { return line.showBadge; }).map(function (line) {
        var chip = document.createElement('span');
        ownBadges.add(chip);
        chip.className = 'imdb-mme-badge';
        chip.textContent = line.badgeLabel;
        chip.style.setProperty('color', line.color, 'important');
        el.appendChild(chip);
        return chip;
      });
    }
  }

  function ensureTip() {
    var tip = document.getElementById('imdb-mme-tip');
    if (tip) return tip;
    tip = document.createElement('div');
    tip.id = 'imdb-mme-tip';
    tip.setAttribute('role', 'tooltip');
    tip.style.cssText = [
      'position: fixed',
      'left: 0',
      'top: 0',
      'z-index: 100000',
      'display: none',
      'max-width: 420px',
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
    tipWidth = tip.offsetWidth;
    tipHeight = tip.offsetHeight;
    moveTip(event);
  }

  var tipWidth, tipHeight, tipPoint, tipFrame;

  function queueTip(event) {
    if (!tipTarget) return;
    tipPoint = { clientX: event.clientX, clientY: event.clientY };
    if (!tipFrame) tipFrame = requestAnimationFrame(function () {
      tipFrame = 0;
      if (tipTarget) moveTip(tipPoint);
    });
  }

  function moveTip(event) {
    var tip = document.getElementById('imdb-mme-tip');
    if (!tip || tip.style.display === 'none') return;
    var x = event.clientX + 16;
    var y = event.clientY + 18;
    if (x + tipWidth > window.innerWidth - 8) x = Math.max(8, event.clientX - tipWidth - 12);
    if (y + tipHeight > window.innerHeight - 8) y = Math.max(8, event.clientY - tipHeight - 12);
    tip.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0)';
  }

  function hideTip() {
    if (tipFrame) cancelAnimationFrame(tipFrame);
    tipFrame = 0;
    var tip = document.getElementById('imdb-mme-tip');
    if (tip) tip.style.display = 'none';
  }

  var tipTarget;
  var ownBadges = new WeakSet();
  var initialized = false;
  var currentUser = '';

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
      '.imdb-mme-badge{display:inline-block;margin-inline-start:.45em;padding:0 .35em;border:1px solid;border-radius:.3em;font-size:.7em}';
    document.head.appendChild(style);
    document.addEventListener('mouseover', function (event) {
      var el = event.target.closest && event.target.closest('.imdb-mme-mark');
      if (painted.has(el) && el !== tipTarget) openTip(el, event);
    });
    document.addEventListener('mousemove', queueTip, { passive: true });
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

  var linkSelector = 'a[href*="/title/tt"],a[href*="/name/nm"],a[href^="title/tt"],a[href^="name/nm"],a[href^="tt"],a[href^="nm"]';
  var maps, heading, panel;
  var roots = new Set();
  var links = new Set();
  var removed = new Set();
  var frame = 0;
  var path = '';
  var pageDirty = true;
  var headingDirty = true;

  function schedule() {
    if (!frame) frame = requestAnimationFrame(flush);
  }

  function getRecord(pathname) {
    var title = TITLE_PATH.exec(pathname);
    var person = !title && NAME_PATH.exec(pathname);
    if (title) return maps[TITLES].get(encodePathNumber(title[1]));
    if (person) return maps[PEOPLE].get(encodePathNumber(person[1]));
  }

  function startHighlight(stored, settings) {
    hideActiveTip();
    painted.forEach(function (_, el) { clearPaint(el); });
    roots.clear();
    links.clear();
    removed.clear();
    maps = null;
    if (!stored) return;
    initializeHighlight();
    maps = buildIndex(stored, settings);
    headingDirty = true;
    roots.add(document.body);
    schedule();
  }

  function rehighlight(userId) {
    if (currentUser === userId) startHighlight(loadStored(userId), preferences(userId));
  }

  function scan(root) {
    if (!root.isConnected) return;
    for (var p = root.parentElement; p; p = p.parentElement) {
      if (roots.has(p)) return;
    }
    if (root.tagName === 'A') links.add(root);
    if (root.childElementCount) root.querySelectorAll(linkSelector).forEach(function (el) { links.add(el); });
  }

  function forget(root) {
    if (root.isConnected) return;
    clearPaint(root);
    if (root.childElementCount) root.querySelectorAll('.imdb-mme-mark').forEach(clearPaint);
  }

  function flush() {
    if (pageDirty || path !== location.pathname) syncPage();
    frame = 0;
    if (headingDirty) {
      headingDirty = false;
      var next = document.querySelector('h1');
      if (heading !== next) clearPaint(heading);
      heading = next;
      var rec = maps && heading && getRecord(location.pathname);
      if (rec) paint(heading, rec);
      else clearPaint(heading);
    }
    if (!maps) return;
    removed.forEach(forget);
    removed.clear();
    var started = performance.now();
    roots.forEach(scan);
    roots.clear();
    var count = 0;
    for (var el of links) {
      links.delete(el);
      var match = el.isConnected && el.origin === location.origin && getRecord(el.pathname);
      if (match) paint(el, match);
      else clearPaint(el);
      // Let the browser handle input and paint between batches on crowded pages.
      if (++count % 32 === 0 && performance.now() - started >= 5) break;
    }
    if (links.size) schedule();
  }

  function pageChanged() {
    pageDirty = true;
    schedule();
  }

  function observeChanges(changes) {
    if (path !== location.pathname || (navigationMenu && !navigationMenu.isConnected)) pageChanged();
    for (var change of changes) {
      var target = change.target;
      if (change.addedNodes.length === 1 && !change.removedNodes.length && ownBadges.has(change.addedNodes[0])) continue;
      if (target.id === '__NEXT_DATA__') { pageChanged(); continue; }
      if (target.id === 'imdb-mme-tip' || (panel && panel.bar.contains(target))) continue;
      if (change.type === 'attributes') {
        if (navigationMenu && navigationMenu.contains(target) && /\/user\/ur\d+/.test(target.pathname || '')) pageChanged();
        if (maps && target.tagName === 'A') links.add(target);
        continue;
      }
      var record = painted.get(target);
      if (record && (!record.badges || record.badges.some(function (chip) { return chip.parentNode !== target; }))) {
        if (target === heading) headingDirty = true;
        else links.add(target);
      }
      for (var node of change.addedNodes) {
        if (node.nodeType !== 1 || ownBadges.has(node) || node.id === 'imdb-mme-tip' || node.id === 'imdb-mme-bar') continue;
        if (node.id === '__NEXT_DATA__') { pageChanged(); continue; }
        if (node.id === 'imdbHeader' || (navigationMenu && navigationMenu.contains(node) &&
            (node.matches('a[href*="/user/ur"]') || (node.childElementCount && node.querySelector('a[href*="/user/ur"]'))))) {
          pageChanged();
        }
        if (node.tagName === 'H1' || (!heading && node.childElementCount && node.querySelector('h1')) ||
            (!panel && LISTS_PATH.test(location.pathname) && (node.matches(LIST_HEADING) ||
              (node.childElementCount && node.querySelector(LIST_HEADING))))) {
          headingDirty = true;
          if (LISTS_PATH.test(location.pathname)) pageDirty = true;
        }
        if (maps && (node.tagName === 'A' || node.childElementCount)) roots.add(node);
      }
      if (maps && painted.size) {
        for (var old of change.removedNodes) {
          if (old.nodeType === 1 && !ownBadges.has(old) && (painted.has(old) || old.childElementCount)) removed.add(old);
        }
      }
    }
    if ((heading && !heading.isConnected) || (panel && (!panel.bar.isConnected || !panel.heading.isConnected))) {
      headingDirty = true;
      if (LISTS_PATH.test(location.pathname)) pageDirty = true;
    }
    if (pageDirty || headingDirty || roots.size || links.size || removed.size) schedule();
  }

  // Only trust explicit viewer fields and account navigation. A profile on the
  // page (or the owner of a public list) need not be the signed-in viewer.
  function viewerOnPage() {
    var next = document.getElementById('__NEXT_DATA__');
    var raw = next && next.textContent || '';
    var listsPage = LISTS_PATH.test(location.pathname);
    var page, owner;
    if (listsPage || /"(?:loggedInUserId|currentUserId|viewer)"\s*:/.test(raw)) {
      try {
        page = JSON.parse(raw).props.pageProps;
        if (listsPage && page) owner = readListsPage(page);
      } catch (error) {}
    }
    navigationMenu = document.getElementById('imdbHeader') || document.querySelector('[data-testid="navbar"],[data-testid="nav-user-menu"]');
    // On Your Lists, use the page's own login and ownership fields. An unrelated
    // widget may also contain "isLoggedIn":false earlier in the same JSON.
    var logged = page && typeof page.isLoggedIn === 'boolean' ? page.isLoggedIn : undefined;
    if (logged === false) return null;
    var candidates = new Set();
    function add(id) { if (/^ur\d+$/.test(id)) candidates.add(id); }
    if (owner && owner.isOwner) add(owner.userId);
    if (page) {
      add(page.loggedInUserId);
      add(page.currentUserId);
      if (page.viewer) add(page.viewer.userId || page.viewer.id);
    }
    if (navigationMenu) navigationMenu.querySelectorAll('a[href*="/user/ur"]').forEach(function (link) {
      if (link.origin !== location.origin) return;
      var match = /^\/user\/(ur\d+)(?:\/(?:lists|watchlist|ratings|checkins))?\/?$/.exec(link.pathname);
      if (match && (/[?&]ref_=nv_usr_(?:prof|lst|rt|wl)(?:_|&|$)/.test(link.search) ||
          /^nav-link-your(?:Profile|Lists|Ratings|Watchlist)$/i.test(link.dataset.testid || ''))) add(match[1]);
    });
    if (candidates.size > 1) return null;
    if (logged == null && !(owner && owner.isOwner && owner.userId)) {
      var flag = /"isLoggedIn"\s*:\s*(true|false)/.exec(raw);
      if (flag) logged = flag[1] === 'true';
    }
    if (logged === false || (!candidates.size && !logged)) return null;
    return { userId: candidates.values().next().value || '', owner: owner };
  }

  var ownerInfo, navigationMenu;
  var checkedUser = '';
  var verifiedUser = '';

  function syncPanel() {
    var route = LISTS_PATH.exec(location.pathname);
    var confirmed = ownerInfo && ownerInfo.isOwner && ownerInfo.userId === currentUser;
    var mine = currentUser && route && (route[1] === currentUser || (route[1] === 'me' && confirmed));
    var anchor = mine && (document.querySelector('main h1') || document.querySelector('h1') ||
      document.querySelector('[role="heading"][aria-level="1"]'));
    if (panel && (!mine || panel.userId !== currentUser || !panel.bar.isConnected || panel.heading !== anchor)) {
      if (refreshController) refreshController.abort(new DOMException('Left the lists page', 'AbortError'));
      panel.remove();
      panel = null;
    }
    if (anchor && !panel) {
      var info = confirmed ? ownerInfo :
        { userId: currentUser, userName: (loadStored(currentUser) || {}).userName || '' };
      panel = installListsPage(info, anchor);
    }
  }

  function syncPage() {
    pageDirty = false;
    path = location.pathname;
    headingDirty = true;
    var viewer = viewerOnPage();
    ownerInfo = viewer && viewer.owner;
    var userId = viewer && viewer.userId || '';
    if (!viewer || (userId && userId !== verifiedUser)) verifiedUser = '';
    if (viewer && !userId) {
      var active = localStorage.getItem('myMovies-active-user');
      if (active && active === verifiedUser) userId = active;
      else if (/^ur\d+$/.test(active) && active !== checkedUser &&
          Object.prototype.hasOwnProperty.call(localStorage, storageKey(active))) {
        // Older pages may expose only the sign-in flag. Check once per document.
        checkedUser = active;
        verifyOwner(active).then(function () {
          if (checkedUser === active && localStorage.getItem('myMovies-active-user') === active) {
            verifiedUser = active;
            pageChanged();
          }
        }).catch(function () {});
      }
    }
    var changed = userId !== currentUser;
    if (changed && refreshController) refreshController.abort(new DOMException('Account changed', 'AbortError'));
    currentUser = userId;
    // Mount settings even with no saved lists and before starting the badge renderer.
    syncPanel();
    if (!changed) return;
    if (snapshot && snapshot.userId !== userId) snapshot = null;
    startHighlight(userId && loadStored(userId), userId && preferences(userId));
  }

  window.addEventListener('storage', function (event) {
    if (!event.key || (snapshot && event.key === storageKey(snapshot.userId))) snapshot = null;
  });
  window.addEventListener('popstate', pageChanged);
  window.addEventListener('pageshow', function (event) { if (event.persisted) pageChanged(); });
  if (window.navigation && typeof window.navigation.addEventListener === 'function') {
    window.navigation.addEventListener('currententrychange', pageChanged);
  }
  new MutationObserver(observeChanges).observe(document.documentElement, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['href']
  });
  if (LISTS_PATH.test(location.pathname)) syncPage();
  schedule();
})();
