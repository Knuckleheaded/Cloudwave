const fs = require('node:fs');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const test = require('node:test');
const src = fs.readFileSync(require.resolve('../ui/app.js'), 'utf8');
function section(start, end) {
  const i = src.indexOf(start), j = src.indexOf(end, i + 1);
  assert(i >= 0 && j > i, start);
  return src.slice(i, j);
}
function setup() {
  const queue = () => ({ tracks: [{ id: 1 }], order: [0], pos: 0 });
  const ctx = vm.createContext({
    queue, S: { current: { id: 1 }, queue: queue(), me: { id: 10, likes_count: 7 }, set: {}, liked: new Set() },
    store: new Map(), P: { loadId: 1 }, audio: { currentTime: 30, pause() { this.paused = true; } },
    SAVE_TIMEOUT: 10000, AbortController, AbortSignal, crypto, Blob, setTimeout, clearTimeout,
    api: async () => ({ collection: [{ id: 2 }] }), fetch: async () => ({ ok: true }), getJSON: async () => ({}),
    hydrate: async list => list, drmOnly: () => false, renderQueuePanel() {}, upcoming() {}, xfReady: () => false,
    $: () => ({ classList: { toggle() {} } }), $$: () => [], setIcon() {}, fmtCount: String, toast() {}, pathOf: x => x,
    STATS: { d: {}, loaded: true, add: { plays: 1 } }, statsEmpty: x => !x.plays, statsBlank: () => ({}), pruneStats() {}
  });
  vm.runInContext([
    section('let settingsTimer;', 'const accountKey =') + section('const accountKey =', ';') + ';',
    section('function next(auto)', 'function prev()'),
    section('function saveLast(', '// ==='),
    section('async function allPages(', '// ==='),
    section('const statsPending =', 'setInterval(statsAppTick')
  ].join('\n'), ctx);
  return ctx;
}
test('library sections collapse independently and restore saved visibility', () => {
  const c = setup();
  const boxes = { 'sb-rated': {}, 'sb-playlists': {} };
  const buttons = Object.keys(boxes).map(id => ({
    textContent: id, classList: new Set(), getAttribute: () => id, setAttribute(key, value) { this[key] = value; }
  }));
  c.document = {getElementById: id => boxes[id]};
  c.$$ = () => buttons;
  vm.runInContext(section('function setupLibraryGroups(', 'function setupLibraryGrip('), c);
  c.setupLibraryGroups();
  assert.equal(buttons[0].classList.has('sb-animated'), false);
  buttons[0].onclick();
  assert.equal(buttons[0].classList.has('sb-animated'), true);
  assert.equal(boxes['sb-rated'].inert, true);
  assert.equal(buttons[0]['aria-expanded'], 'false');
  assert.equal(boxes['sb-playlists'].inert, false);
  buttons[1].onclick();
  buttons[0].onclick();
  c.flushSettings();
  c.S.set = c.store.get('cw.settings');
  c.setupLibraryGroups();
  assert.equal(buttons[0]['aria-expanded'], 'true');
  assert.equal(boxes['sb-playlists'].inert, true);
});
test('last song is scoped to the listener', async () => {
  const c = setup();
  await c.saveLast();
  c.S.me.id = 11;
  assert.equal(await c.loadLast(), null);
  c.S.me.id = 10;
  assert.equal((await c.loadLast()).pos, 30);
});
test('late recommendations ignored after disabling autoplay', async () => {
  const c = setup(), pending = c.autoplayMore();
  c.S.set.autoplay = false;
  c.autoplayDrop();
  await pending;
  assert.equal(c.S.queue.order.length, 1);
  c.S.set.autoplay = true;
  await c.autoplayMore();
  assert.equal(c.S.queue.order.length, 2);
});
test('failed recommendations cannot pause a new queue', async () => {
  const c = setup();
  c.api = async () => ({ collection: [] });
  c.next(true);
  c.S.queue = c.queue();
  await new Promise(setImmediate);
  assert.equal(c.audio.currentTime, 30);
  assert(!c.audio.paused);
});
test('like count follows success and rolls back failures', async () => {
  const c = setup();
  await c.toggleLike(c.S.current);
  assert.equal(c.S.me.likes_count, 8);
  c.api = async () => { throw Error('offline'); };
  await c.toggleLike(c.S.current);
  assert.equal(c.S.me.likes_count, 8);
  assert(c.S.liked.has(1));
});
test('a second click opens playlist choices even while the initial like is pending', async () => {
  const c = setup(), writes = [], anchor = {};
  let finish, opened;
  c.api = (_, method) => new Promise(resolve => { writes.push(method); finish = resolve; });
  c.openSavePicker = (track, button) => { opened = {track, button}; };
  const first = c.playerLike({currentTarget:anchor});
  c.playerLike({currentTarget:anchor});
  assert.equal(opened.track, c.S.current);
  assert.equal(opened.button, anchor);
  assert.deepEqual(writes, ['PUT']);
  finish();
  await first;
  assert(c.S.liked.has(1));
});

function pickerContext() {
  const c = setup();
  Object.assign(c.S, {route:{v:'home'},ratedPl:{5:50},playlists:[11,12,13].map(id=>({id,user_id:10}))});
  c.playlistRemoved = () => false;
  c.artRaw = url => url;
  vm.runInContext(section('const playlistPath =','let copyingPlaylist') +
    section('const plOwner =','const plArt =') +
    section('const playlistContents =','function openSavePicker('), c);
  return c;
}

test('playlist choices check complete membership and reuse IDs only until edited', async () => {
  const c = pickerContext(), p = c.S.playlists[0], signal = new AbortController().signal;
  let reads = 0;
  c.api = async () => { reads++; return {...p, tracks:[{id:1}], track_count:1}; };
  assert.equal(await c.pickerContains(p,1,signal),true);
  assert.equal(await c.pickerContains(p,2,signal),false);
  assert.equal(reads,1);
  c.post = async () => ({count:0});
  await c.savePickerChanges([{p,saved:true,checked:false}],c.S.current,c.S.me);
  assert.equal(p.track_count,0);
  c.api = async () => ({...p, tracks:[], track_count:5});
  await assert.rejects(c.pickerContains(p,1,signal),/all the tracks/);
});

test('Done saves only edits and retries only failed playlists', async () => {
  const c = pickerContext(), writes = [];
  c.S.liked.add(1);
  c.api = async (_,method) => writes.push(method);
  c.post = async (path, body) => {
    writes.push(path + body.id);
    if (writes.length === 3) throw Error('offline');
    return {count:2};
  };
  const [a,b,d] = c.S.playlists;
  const rows = [{saved:true,checked:false},{p:a,saved:false,checked:true},
    {p:b,saved:true,checked:false},{p:d,saved:true,checked:true},{p:d,saved:null,checked:false}];
  assert.equal(await c.savePickerChanges(rows,c.S.current,c.S.me),false);
  assert.equal(c.S.liked.has(1),false);
  assert.equal(await c.savePickerChanges(rows,c.S.current,c.S.me),true);
  assert.deepEqual(writes,['DELETE','/pl/add11','/pl/remove12','/pl/remove12']);
});

test('the picker never writes to albums, rating playlists, or other accounts', async () => {
  const c = pickerContext(), writes = [];
  c.post = async path => writes.push(path);
  const rows = [{id:50,user_id:10},{id:21,user_id:10,is_album:true},{id:24,user_id:55}]
    .map(p => ({p,saved:false,checked:true}));
  assert.equal(await c.savePickerChanges(rows,c.S.current,c.S.me),false);
  assert.equal(await c.savePickerChanges([{p:c.S.playlists[0],saved:true,checked:false}],c.S.current,{id:20}),false);
  assert.deepEqual(writes,[]);
});

test('pagination stops on a repeated next link', async () => {
  const c = setup();
  c.api = async p => ({ collection: [p], next_href: 'second' });
  assert.equal((await c.allPages('first')).join(','), 'first,second');
});
test('stats retries keep their receipt and separate new plays', async () => {
  const c = setup(), sent = [];
  c.fetch = async (_, opts) => { sent.push(JSON.parse(opts.body)); return { ok: sent.length > 1 }; };
  await c.saveStats();
  c.STATS.add.plays = 2;
  await c.saveStats();
  await c.saveStats();
  assert.deepEqual(sent[0], sent[1]);
  assert.notEqual(sent[1].batch, sent[2].batch);
  assert.equal(sent[2].plays, 2);
});
test('immediate close saves the last settings change', () => {
  const c = setup();
  c.S.set.volume = 0.6;
  c.saveSettings();
  c.flushSettings();
  assert.equal(c.store.get('cw.settings').volume, 0.6);
});

test('library pages discard track lists while retaining artwork and owner', async () => {
  const c = setup();
  c.artRaw = url => url;
  vm.runInContext(section('function playlistCover(', 'const plArt =') + section('function librarySummary(', 'let libraryRequest'), c);
  const p = c.librarySummary({id: 5, tracks: [{artwork_url:'cover'}], user: {id: 4, username:'user', bio:'long'}});
  assert.equal(p.calculated_artwork_url, 'cover');
  assert.equal(p.user.id, 4);
  assert(!('tracks' in p));
  assert(!('bio' in p.user));
  let calls = 0;
  c.api = async () => { calls++; return {collection:[p],next_href:'next'}; };
  assert.equal((await c.allPages('first', c.librarySummary, () => false)).length, 0);
  assert.equal(calls, 1);
});

test('shelves mount once when reached, disconnect on navigation', () => {
  const c = setup();
  let callback, leave, rendered = 0, disconnected = 0;
  Object.assign(c, {
    h: () => ({style:{},addEventListener(){},append(){}}), ic: () => {}, debounce: fn => fn,
    requestAnimationFrame: fn => fn(), onViewLeave: fn => { leave = fn; },
    IntersectionObserver: class {
      constructor(fn) { callback = fn; }
      observe() {}
      disconnect() { disconnected++; }
    }
  });
  vm.runInContext(section('function shelf(', 'function anyCard('), c);
  const images = Array.from({length:8}, () => ({loading:'lazy'}));
  c.shelf('mock', images, image => {
    rendered++;
    return { querySelector: () => image };
  });
  callback([{isIntersecting:false}]);
  assert.equal(rendered, 0);
  callback([{isIntersecting:true}]);
  callback([{isIntersecting:true}]);
  assert.equal(rendered, 8);
  assert(images.slice(0, 6).every(image => image.loading === 'eager'));
  assert(images.slice(6).every(image => image.loading === 'lazy'));
  leave();
  assert.equal(disconnected, 2);
});

test('idle memory request resets on input', () => {
  const c = setup(), events = {}, messages = [];
  let tick;
  Object.assign(c, {
    window: { addEventListener(name,fn) { events[name]=fn; } },
    sendIpc: msg => messages.push(msg), setTimeout(fn) { tick = fn; return 1; }, clearTimeout() {}
  });
  vm.runInContext(section('function watchActivity()', 'function wire()'), c);
  c.watchActivity();
  tick();
  events.scroll();
  events.keydown();
  assert.deepEqual(messages, ['page-idle','page-active']);
});


test('playlist copying keeps track order and detects incomplete responses', () => {
  const c = setup();
  vm.runInContext(section('function playlistCopyTracks(', 'let copyingPlaylist'), c);
  assert.equal(Array.from(c.playlistCopyTracks({ tracks: [{ id: 8 }, { id: 2 }, { id: 8 }] })).join(','), '8,2,8');
  assert.equal(c.playlistCopyTracks({ track_count: 0, tracks: [] }).length, 0);
  assert.throws(() => c.playlistCopyTracks({ track_count: 2, tracks: [{ id: 8 }] }), /all the tracks/);
  assert.throws(() => c.playlistCopyTracks({ tracks: [null] }), /all the tracks/);
  assert.throws(() => c.playlistCopyTracks({ tracks: Array.from({ length: 501 }, (_, i) => ({ id: i + 1 })) }), /500/);
});

test('cover links use the real HTTPS image address', () => {
  const c = setup();
  const msgs = [];
  Object.assign(c, { URL, artRaw: s => s.replace('-large.', '-t500x500.'), menuItem: (_i, label, action) => ({label, action}), sendIpc: x => msgs.push(x) });
  vm.runInContext(section('function coverLinkItems(', 'function coverMenu('), c);
  assert.equal(c.coverLinkItems('http://i1.sndcdn.com/art-large.jpg').length, 0);
  assert.equal(c.coverLinkItems('https://sndcdn.com.example.com/a').length, 0);
  const items = c.coverLinkItems('https://i1.sndcdn.com/art-large.jpg');
  assert.equal(items[0].label, 'Copy image link');
  items[1].action();
  assert.equal(msgs[0], 'open:https://i1.sndcdn.com/art-t500x500.jpg');
});

test('copy actions exclude albums with playlist IDs', () => {
  const c = setup();
  c.plKey = p => p.id || p.urn;
  vm.runInContext(section('const canCopyPlaylist =', 'let copyingPlaylist') + '\nglobalThis.canCopyPlaylist = canCopyPlaylist;', c);
  assert.equal(c.canCopyPlaylist({ id: 21, kind: 'playlist', is_album: true }), false);
  assert.equal(c.canCopyPlaylist({ id: 21, kind: 'playlist', is_album: false }), true);
  assert.throws(() => c.playlistCopyTracks({ is_album: true, tracks: [] }), /Choose a playlist/);
});

test('playlist covers skip the owner avatar and fall back to track artwork', () => {
  const c = setup();
  c.artRaw = url => url?.replace('-small.', '-large.');
  vm.runInContext(section('function playlistCover(', 'const plArt ='), c);
  const p = { artwork_url: 'avatar-small.jpg', user: { avatar_url: 'avatar-large.jpg' }, tracks: [{}, { artwork_url: 'track.jpg' }] };
  assert.equal(c.playlistCover(p), 'track.jpg');
  assert.equal(c.playlistCover({ ...p, calculated_artwork_url: 'playlist.jpg' }), 'playlist.jpg');
  assert.equal(c.playlistCover({ ...p, tracks: [] }), '');
});

test('deleted playlists are removed immediately and ignored in later refreshes', () => {
  const c = setup();
  let route;
  Object.assign(c, { plKey: p => p.id, go: v => { route = v; }, renderSidebar() {}, saveFolders() {} });
  c.S.playlists = [{id: 42}, {id: 7}];
  c.S.savedPl = new Set([42]);
  c.S.plPhoto = new Map([[42,'cover']]);
  c.S.route = {v: 'playlist', id: 42};
  c.S.folders = [{items:['42', '7']}];
  vm.runInContext(section('let libraryRequest = 0;', 'async function loadPlaylists'), c);
  c.removePlaylistFromLibrary(42,true);
  assert.equal(c.playlistRemoved('42'), true);
  assert.equal(c.S.playlists.map(p => p.id).join(','), '7');
  assert.equal(c.S.folders[0].items.join(','), '7');
  assert.equal(c.store.get('cw.deletedPlaylists.10').join(','), '42');
  assert.equal(route.v, 'home');
});

test('Spotify export keeps playlist and track order and identifies unsupported items', () => {
  const c = setup();
  vm.runInContext(section('function spotifyPlaylists(', 'function spotifyMatch('), c);
  const playlists = c.spotifyPlaylists({ playlists: [
    { name: 'Mix', items: [{ track: { trackName: 'First', artistName: 'Artist' } }, { episode: { episodeName: 'Podcast' } }, { track: { trackName: 'Last', artistName: 'Another' } }] },
    { name: 'Empty', items: [] }
  ] });
  assert.equal(playlists.length, 2);
  assert.equal(playlists[0].items.map(t => t.title || t.label).join(','), 'First,Podcast,Last');
  assert.equal(playlists[0].items[0].artist, 'Artist');
  assert.throws(() => c.spotifyPlaylists([{ master_metadata_track_name: 'History entry' }]), /Playlist JSON/);
});

function songMenuContext() {
  const c = setup();
  c.handlers = {};
  c.$$ = selectors => selectors.split(', ').map(selector => ({
    addEventListener(type, fn) { assert.equal(type, 'contextmenu'); c.handlers[selector] = fn; }
  }));
  c.h = (tag, props) => ({tag, ...props});
  c.starsEl = () => null;
  c.repostBlock = () => true;
  c.menuItem = (icon, label, action) => ({label, action});
  c.showMenu = (_, items) => {
    for (const item of c.items || []) item.isConnected = false;
    c.items = items.filter(Boolean);
    for (const item of c.items) item.isConnected = true;
  };
  c.navigator = {clipboard:{writeText: async url => { c.copied = url; }}};
  c.artRaw = url => url;
  c.URL = URL;
  vm.runInContext(section('const coverSrc =', 'async function saveCover(') +
    section('async function trackMenu(', '// ==='), c);
  c.bindPlayerMenus();
  return c;
}

test('Player menus copy the clicked song and keep image actions on covers', async () => {
  const c = songMenuContext();
  const song = {id:1, title:'Song', permalink_url:'https://soundcloud.com/a/song', artwork_url:'https://i1.sndcdn.com/art.jpg'};
  c.S.current = null;
  c.handlers['.pl-meta']({});
  assert.equal(c.items, undefined);
  for (const selector of ['.pl-meta','.np-titles','.imm-meta','#np-info','.mini-wrap','#disc-wrap','.imm-wrap']) {
    c.S.current = song;
    c.handlers[selector]({});
    c.S.current = {id:2, permalink_url:'https://soundcloud.com/b/other'};
    await c.items.find(i => i.label === 'Copy link').action();
    assert.equal(c.copied,song.permalink_url);
    assert.equal(c.items.some(i => i.label === 'Copy image link'),selector.endsWith('wrap'));
    assert.ok(c.items.some(i => i.label === 'Add to queue'));
  }
});

test('Song menus resolve partial tracks without replacing a newer menu', async () => {
  const c = songMenuContext();
  const song = {id:1, title:'Song', permalink_url:'https://soundcloud.com/a/song'};
  c.hydrate = async () => [song];
  await c.trackMenu({}, {id:'1'});
  await c.items.find(i => i.label === 'Copy link').action();
  assert.equal(c.copied,song.permalink_url);
  const pending = c.trackMenu({}, {id:1});
  await c.trackMenu({}, {id:2, permalink_url:'https://soundcloud.com/b/other'});
  await pending;
  await c.items.find(i => i.label === 'Copy link').action();
  assert.equal(c.copied,'https://soundcloud.com/b/other');
});

test('Spotify matching rejects titles from other artists and unavailable tracks', () => {
  const c = setup();
  c.playable = t => Boolean(t?.title);
  c.tArtist = t => t.user.username;
  vm.runInContext(section('function spotifyText(', 'function spotifyImportDialog('), c);
  const track = { title: 'Déjà Vu', artist: 'The Artist' };
  const songs = [
    { id: 1, title: 'Déjà Vu', user: { username: 'Another Artist' } },
    { id: 2, title: 'Déjà Vu', policy: 'BLOCK', user: { username: 'The Artist' } },
    { id: 3, title: 'Deja Vu', user: { username: 'the artist' } }
  ];
  assert.equal(c.spotifyMatch(track, songs).id, 3);
  assert.equal(c.spotifyMatch(track, songs.slice(0,2)), null);
  assert.equal(c.spotifyMatch(track, [{ id: 4, title: 'The Artist - Déjà Vu', user: {username: 'Label'} }]), null);
});

test('Spotify links accept playlist URLs and reject other destinations', () => {
  const c = setup();
  c.URL = URL;
  vm.runInContext(section('function spotifyPlaylistId(', 'function spotifyImportDialog('), c);
  const id = '37i9dQZF1DXcBWIGoYBM5M';
  assert.equal(c.spotifyPlaylistId('https://open.spotify.com/playlist/' + id + '?si=share'), id);
  assert.equal(c.spotifyPlaylistId('https://open.spotify.com/intl-de/embed/playlist/' + id), id);
  assert.equal(c.spotifyPlaylistId('https://open.spotify.com/album/' + id), null);
  assert.equal(c.spotifyPlaylistId('https://open.spotify.com.example.com/playlist/' + id), null);
  assert.equal(c.spotifyPlaylistId('https://open.spotify.com/playlist/' + id + '/other'), null);
});

test('playlist thumbnails only retain images near the viewport', async () => {
  const c = setup();
  const classes = new Set();
  const image = { removeAttribute(name) { delete this[name]; } };
  const tile = { isConnected: true, classList: { add: name => classes.add(name), remove: name => classes.delete(name) } };
  let intersect;
  Object.assign(c, {
    imgEl: () => image, playlistCover: p => p.cover, ic() {}, h: () => tile,
    artUrl: (url, size) => url + '-' + size,
    IntersectionObserver: class { constructor(cb) { intersect = cb; } observe() {} }
  });
  vm.runInContext(section('const artworkRequests', 'function sidebarPlaylist('), c);
  assert.equal(c.libraryArtwork({ id: 21, cover: 'art' }), tile);
  assert.equal(image.src, undefined);
  intersect([{target:tile,isIntersecting:true}]);
  assert.equal(image.src, 'art-t67x67');
  assert.equal(image.hidden, undefined);
  image.onload();
  assert(classes.has('has-cover'));
  intersect([{target:tile,isIntersecting:false}]);
  assert.equal(image.src, undefined);
  assert(!classes.has('has-cover'));
});

test('a late artwork lookup cannot attach an offscreen thumbnail', async () => {
  const c = setup();
  let intersect, resolve;
  const image = { removeAttribute(name) { delete this[name]; } };
  const tile = { isConnected: true, classList: { add() {}, remove() {} } };
  Object.assign(c, {
    imgEl: () => image, playlistCover: p => p.cover, ic() {}, h: () => tile,
    artUrl: url => url, playlistPath: id => String(id), plKey: p => p.id,
    api: () => new Promise(done => { resolve = done; }),
    IntersectionObserver: class { constructor(cb) { intersect = cb; } observe() {} }
  });
  vm.runInContext(section('const artworkRequests', 'function sidebarPlaylist('), c);
  c.libraryArtwork({id: 42});
  intersect([{target:tile,isIntersecting:true}]);
  intersect([{target:tile,isIntersecting:false}]);
  resolve({cover:'art'});
  await new Promise(setImmediate);
  assert.equal(image.src, undefined);
});

test('Spotify search retries with a cleaner title and preserves version checks', async () => {
  const c = setup();
  const calls = [];
  c.playable = t => Boolean(t?.title);
  c.tArtist = t => t.user.username;
  c.enc = encodeURIComponent;
  c.api = async path => {
    calls.push(decodeURIComponent(path.split('&q=')[1]));
    return { collection: calls.length > 1 ? [
      { id: 2, title: 'Str8 Like Dat (prod. Test)', duration: 180000, user: { username: 'lilshine' } }
    ] : [] };
  };
  vm.runInContext(section('function spotifyText(', 'function spotifyPlaylistId('), c);
  const track = { title:'Str8 Like Dat (feat. Guest)', artist:'Lil Shine', duration:181000 };
  assert.equal((await c.spotifySearch(track, new AbortController().signal)).match.id, 2);
  assert.deepEqual(calls, ['Lil Shine Str8 Like Dat (feat. Guest)', 'Lil Shine Str8 Like Dat', 'Str8 Like Dat Lil Shine', 'Str8 Like Dat']);
  assert.equal(c.spotifyMatch(track, [{id:3,title:'Str8 Like Dat (Slowed)',duration:220000,user:{username:'Lil Shine'}}]), null);
  assert.equal(c.spotifyMatch(track, [{id:3,title:'Str8 Like Dat',duration:220000,user:{username:'Lil Shine'}}]), null);
});

test('Closest mode recovers loose results and respects manual overrides across mode changes', async () => {
  const c = setup();
  c.playable = () => true;
  c.enc = encodeURIComponent;
  vm.runInContext(section('function spotifyText(', 'function spotifyPlaylistId('), c);
  const song = {title:'rock song',artist:'Llondon actress',duration:170000};
  const candidate = {id:5,title:'rock s0ng',duration:170200,user:{username:song.artist}};
  c.api = async () => ({collection:[
    {id:1,title:'rock',duration:220000,user:{username:'Other'}},
    {...candidate,id:2,title:song.title,policy:'SNIP'},candidate
  ]});
  const signal = new AbortController().signal;
  const {match, suggestions} = await c.spotifySearch(song,signal);
  assert.equal(match,null);
  assert.deepEqual(Array.from(suggestions,t=>t.id),[5,1]);
  const resolved = [10,null,null,44,null,null];
  const rows = [
    {index:1,id:5,choice:{}}, {index:2,id:6,choice:{},likely:true},
    {index:3,id:7,choice:{},manual:true}, {index:4,id:8,choice:{},manual:true}
  ];
  c.spotifyApplyFallbacks(rows,resolved,'closest');
  assert.deepEqual(resolved,[10,5,6,44,null,null]);
  assert.equal(rows[0].choice.value,'5');
  c.spotifyApplyFallbacks(rows,resolved,'likely');
  assert.deepEqual(resolved,[10,null,6,44,null,null]);
  c.spotifyApplyFallbacks(rows,resolved,'strict');
  assert.deepEqual(resolved,[10,null,null,44,null,null]);
  c.api = async () => ({collection:[{...candidate,policy:'BLOCK'}]});
  assert.equal((await c.spotifySearch(song,signal)).suggestions.length,0);
});

test('Smart Scan uses credits and timing without silently importing reuploads', () => {
  const c = setup();
  c.playable = () => true;
  vm.runInContext(section('function spotifyText(', 'function spotifyPlaylistId('), c);
  const song = {title:'Str8 Like Dat', artist:'Lil Shine', duration:180000};
  const label = {id:1, title:'Str8 Like Dat (prod.Test) [Official Audio]', user:{username:'Distributor'},
    publisher_metadata:{artist:'Lil Shine, Guest'}, duration:181000};
  assert.equal(c.spotifyMatch(song,[label]).id,1);
  assert.equal(c.spotifyMatch(song,[{...label,duration:186000}]),null);
  assert.equal(c.spotifyMatch(song,[{...label,duration:undefined}]),null);
  const second = {title:'February', artist:'Diegointhedark', duration:160000};
  const alt = {id:2,title:'February',duration:159900,user:{username:second.artist,permalink:'other-handle'}};
  assert.equal(c.spotifyMatch(second,[alt]),null);
  assert.equal(c.spotifyLikely(second,alt),true);
  assert.equal(c.spotifyLikely(second,{...alt,publisher_metadata:{artist:'Wrong'}}),false);
  const third = {title:'rock song',artist:'Llondon actress',duration:170000};
  const repost = {id:3,title:'Llondon actress - rock song',duration:170000,user:{username:'Fan'}};
  assert.equal(c.spotifyMatch(third,[repost]),null);
  assert.equal(c.spotifyLikely(third,repost),true);
  assert.equal(c.spotifyLikely(third,{...repost,title:'rock song'}),false);
  assert.equal(c.spotifyLikely(third,{...repost,title:repost.title+' (Remix)'}),false);
});

test('Spotify Smart Scan prefers verified artists over earlier uploader lookalikes', async () => {
  const c = setup();
  const calls = [];
  c.playable = t => Boolean(t?.title);
  c.enc = encodeURIComponent;
  const song = {title:'Never Let Me Go', artist:'Llondon Actress', duration:180000};
  const lookalike = {id: 1, title: song.title, duration:180000, user:{username: song.artist, permalink:'fan-music'}};
  const assumed = {id: 2, title: song.title, duration:180000, user:{username: song.artist, permalink:'llondon-actress'}};
  const verified = {id: 3, title: song.title, duration:180000, user:{username:'LLONDON', full_name:song.artist, verified:true}};
  const prefixOnly = {id: 4, title: song.artist + ' - ' + song.title, duration:180000, user:{username:'Reuploads'}};
  c.api = async () => {
    calls.push(1);
    return {collection: calls.length === 1 ? [lookalike, assumed, prefixOnly] : [verified]};
  };
  vm.runInContext(section('function spotifyText(', 'function spotifyPlaylistId('), c);
  assert.equal(c.spotifyMatch(song,[lookalike,prefixOnly]),null);
  assert.equal((await c.spotifySearch(song,new AbortController().signal)).match.id,3);
  assert.equal(calls.length,2);
});
