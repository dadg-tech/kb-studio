const $ = (id) => document.getElementById(id);
const kinds = new Map([['project', 'Projects'], ['contract', 'Contracts'], ['adr', 'ADRs'], ['gotcha', 'Gotchas']]);
const labels = new Map([['project', 'Project'], ['contract', 'Contract'], ['adr', 'ADR'], ['gotcha', 'Gotcha']]);
const number = new Intl.NumberFormat();
let graph = { nodes: [], edges: [] };
let zoom = 1;
let selected;
let noteTrigger;
let noteRequest = 0;
let searchRequest = 0;

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content != null) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function svgElement(tag, attributes, content) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (content != null) node.textContent = content;
  return node;
}

function noteButton(text, uri, className = 'link') {
  const button = element('button', text, className);
  button.type = 'button';
  button.addEventListener('click', () => openNote(uri, button));
  return button;
}

async function api(route, params) {
  const query = params ? '?' + new URLSearchParams(params) : '';
  const response = await fetch('/api/' + route + query);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function fillSelect(select, all, options) {
  const initial = select.value;
  select.replaceChildren(element('option', all));
  select.firstChild.value = '';
  for (const [value, title] of options) {
    const option = element('option', title);
    option.value = value;
    select.append(option);
  }
  if ([...select.options].some((option) => option.value === initial)) select.value = initial;
}

function metric(value, label) {
  const item = element('div', null, 'metric');
  item.append(element('strong', number.format(value)), element('small', label, 'muted'));
  return item;
}

function updateHighlight() {
  const neighbors = new Set([selected]);
  for (const edge of $('graph').querySelectorAll('.edge')) {
    const { source, target } = edge.dataset;
    const active = source === selected || target === selected;
    if (active) neighbors.add(source).add(target);
    edge.classList.toggle('active', active);
    edge.classList.toggle('dimmed', Boolean(selected) && !active);
  }
  for (const node of $('graph').querySelectorAll('.node')) {
    const active = node.dataset.uri === selected;
    node.setAttribute('aria-pressed', active);
    node.classList.toggle('active', active);
    node.classList.toggle('dimmed', Boolean(selected) && !neighbors.has(node.dataset.uri));
  }
}

function updateZoom() {
  const svg = $('graph');
  svg.setAttribute('width', Number(svg.dataset.width) * zoom);
  svg.setAttribute('height', Number(svg.dataset.height) * zoom);
  $('zoom-reset').textContent = Math.round(zoom * 100) + '%';
  $('zoom-in').disabled = zoom >= 2;
  $('zoom-out').disabled = zoom <= .5;
}

function drawGraph() {
  const svg = $('graph');
  const filter = $('graph-kind').value;
  const visible = graph.nodes.filter((node) => !filter || node.kind === filter);
  const columns = [...new Set([...kinds.keys(), ...visible.map((node) => node.kind)])]
    .map((kind) => [kind, visible.filter((node) => node.kind === kind)])
    .filter(([, nodes]) => nodes.length);

  const positions = new Map();
  const titles = [];
  const cards = [];
  columns.forEach(([kind, nodes], column) => {
    const x = 24 + column * 264;
    titles.push(svgElement('text', { x, y: 32, class: 'lane' }, (kinds.get(kind) ?? kind) + ' / ' + nodes.length));
    nodes.forEach((node, index) => {
      const y = 48 + index * 84;
      positions.set(node.uri, { x, y });
      const group = svgElement('g', {
        class: 'node', tabindex: 0, role: 'button', 'aria-label': node.title,
        'data-kind': node.kind, 'data-uri': node.uri, transform: 'translate(' + x + ' ' + y + ')',
      });
      const chars = Array.from(node.title);
      const caption = chars.length <= 24 ? node.title : chars.slice(0, 23).join('') + '…';
      group.append(
        svgElement('title', {}, node.title + ' (' + node.uri + ')'),
        svgElement('rect', { width: 204, height: 62, rx: 7 }),
        svgElement('text', { x: 12, y: 23, class: 'node-kind' }, labels.get(node.kind) ?? node.kind),
        svgElement('text', { x: 12, y: 45 }, caption),
      );
      const activate = () => openNote(node.uri, group);
      group.addEventListener('click', activate);
      group.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        activate();
      });
      cards.push(group);
    });
  });

  const edges = [];
  for (const edge of graph.edges) {
    const a = positions.get(edge.source);
    const b = positions.get(edge.target);
    if (!a || !b) continue;
    const right = a.x <= b.x;
    const start = a.x + (right ? 204 : 0);
    const end = b.x + (a.x === b.x || !right ? 204 : 0);
    const bend = Math.max(25, Math.abs(start - end) * .4) * (right ? 1 : -1);
    const y1 = a.y + 32;
    const y2 = b.y + 32;
    const d = a === b
      ? `M ${start} ${y1 - 8} c 40 -30 40 40 0 24`
      : `M ${start} ${y1} C ${start + bend} ${y1}, ${end + (a.x === b.x ? bend : -bend)} ${y2}, ${end} ${y2}`;
    edges.push(svgElement('path', { d, class: 'edge ' + edge.kind, 'data-source': edge.source, 'data-target': edge.target }));
  }

  const width = Math.max(1, columns.length * 264 + 14);
  const height = 70 + 84 * Math.max(1, ...columns.map(([, nodes]) => nodes.length));
  svg.dataset.width = width;
  svg.dataset.height = height;
  svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
  svg.replaceChildren(...edges, ...titles, ...cards);
  svg.toggleAttribute('hidden', !visible.length);
  $('graph-empty').hidden = Boolean(visible.length);
  $('graph-count').textContent = visible.length + ' notes · ' + edges.length + ' connections';
  updateZoom();
  updateHighlight();
}

function renderOverview(data) {
  $('vault-name').textContent = data.name;
  $('freshness').replaceChildren(...['fresh', 'drifted', 'unverified', 'missing', 'unknown'].map((status) =>
    metric(data.freshness[status] ?? 0, status[0].toUpperCase() + status.slice(1))));
  const cards = data.projects.map((project) => {
    const card = element('article', null, 'project-card');
    const title = element('h3');
    title.append(noteButton(project.name || project.slug, project.uri));
    const status = project.repo.head ? 'HEAD ' + project.repo.head.slice(0, 12) : 'Repository ' + project.repo.status;
    card.append(title);
    if (project.summary) card.append(element('p', project.summary, 'muted'));
    card.append(
      element('code', project.slug, 'muted'),
      element('small', status, 'status ' + project.repo.status),
      element('small', project.notes + ' notes · ' + project.drifted + ' drifted', 'muted'),
    );
    return card;
  });
  $('projects').replaceChildren(...(cards.length ? cards : [element('p', 'No projects in registry.yaml.', 'empty')]));
  const renderQueue = () => {
    const filter = name => $('review-'+name).value.trim().toLowerCase();
    const drifted = data.drifted.filter(note =>
      note.owner.toLowerCase().includes(filter('owner')) &&
      (!filter('project') || note.projects.some(p=>p.toLowerCase()===filter('project'))) &&
      note.severity.toLowerCase().includes(filter('severity')) &&
      (!filter('age') || (note.age!==null && note.age>=Number(filter('age'))))
    ).map((note) => {
    const row = noteButton(note.title, note.uri, 'row');
    row.append(element('small',[note.owner || 'Unassigned',note.severity,note.age===null?'Age unknown':note.age+' days',note.reads+' reads'].join(' · ')));
    const changes = note.freshness.details.filter((item) => item.status === 'drifted');
    row.append(element('small', changes.map((item) => item.project + ' (+' + item.commitsBehind + ')').join(', ')));
    return row;
  });
  $('drifted').replaceChildren(...(drifted.length ? drifted : [element('p', 'No drifted notes found.', 'empty')]));
  };
  for(const input of document.querySelectorAll('#drift-view input')) input.oninput=renderQueue;
  renderQueue();
  const projectOptions = new Map(data.projects.map(({ slug, name }) => [slug, name || slug]));
  for (const node of graph.nodes) for (const slug of node.projects) if (!projectOptions.has(slug)) projectOptions.set(slug, slug);
  fillSelect($('search-project'), 'All projects', projectOptions);
}

async function updateSearch() {
  const request = ++searchRequest;
  try {
    const result = await api('search', { q: $('query').value, kind: $('search-kind').value, project: $('search-project').value });
    if (request !== searchRequest) return;
    $('budget').replaceChildren(
      metric(result.tokens.L0, 'L0 · catalog'), metric(result.tokens.L1, 'L1 · capsule'),
      metric(result.tokens.L2, 'L2 · full notes'), metric(result.fullVaultTokens, 'Full vault'),
    );
    $('search-count').textContent = result.results.length + (result.results.length === 1 ? ' result' : ' results');
    const rows = result.results.map((note) => {
      const row = noteButton('', note.uri, 'row');
      row.dataset.kind = note.kind;
      row.append(element('strong', note.title), element('small', (labels.get(note.kind) ?? note.kind) + ' · ' + number.format(note.tokens.L2) + ' full-note tokens'));
      if (note.summary) row.append(element('span', note.summary, 'muted'));
      return row;
    });
    $('results').replaceChildren(...(rows.length ? rows : [element('p', 'No results. Try another query or clear a filter.', 'empty')]));
  } catch (error) {
    if (request === searchRequest) {
      $('budget').replaceChildren();
      $('search-count').textContent = '';
      $('results').replaceChildren(element('p', error.message, 'empty error'));
    }
  }
}

function renderBody(note) {
  const body = element('pre', null, 'note-body');
  const pattern = /kb:\/\/[\p{L}\p{N}._%/#~\\-]+/giu;
  let sectionIndex = 0;
  const anchors = new Map();
  function appendText(parent, text) {
    let offset = 0;
    for (const match of text.matchAll(pattern)) {
      const uri = match[0].replace(/\.+$/, '');
      parent.append(text.slice(offset, match.index), noteButton(uri, uri));
      offset = match.index + uri.length;
    }
    parent.append(text.slice(offset));
  }
  const lines = note.body.split('\n');
  lines.forEach((line, index) => {
    const section = note.sections[sectionIndex];
    if (section?.line === index) {
      const heading = element('span', null, 'note-heading');
      appendText(heading, line);
      anchors.set(section.anchor, heading);
      body.append(heading);
      sectionIndex++;
    } else {
      appendText(body, line + (index < lines.length - 1 ? '\n' : ''));
    }
  });
  return { body, anchors };
}

function renderRefs(title, refs, missing) {
  const section = element('section', null, 'note-refs');
  section.append(element('h2', title));
  for (const ref of refs) {
    const linkText = ref.title + (ref.uri.includes('#') ? ' #' + ref.uri.split('#')[1] : '');
    section.append(ref.resolved === false ? element('span', ref.uri + ' (unresolved)', 'muted') : noteButton(linkText, ref.uri));
  }
  if (!refs.length) section.append(element('span', missing, 'muted'));
  return section;
}

function proposalForm(note) {
  const options=note.freshness.details.filter(item=>item.head && note.projects.includes(item.project));
  if(!options.length || !note.hash) return element('small','No verified repository available','muted');
  const details=element('details');
  const form=element('form',null,'proposal');
  details.append(element('summary','Export review proposal'),form);
  function field(name,tag,values=[]) {
    const label=element('label',name);
    const input=element(tag);
    for(const value of values) input.append(element('option',value));
    label.append(input);
    form.append(label);
    return input;
  }
  const project=field('Project','select',options.map(item=>item.project));
  const action=field('Decision','select',['confirm','edit','replace','defer']);
  const reason=field('Reason','input');
  reason.required=true;
  reason.maxLength=500;
  const value=field('New body, replacement URI or review date','textarea');
  action.onchange=()=>{
    value.parentElement.hidden=action.value==='confirm';
    value.required=action.value!=='confirm';
    value.value=action.value==='edit'?note.body:'';
  };
  action.onchange();
  const download=element('button','Download proposal');
  download.type='submit';
  form.append(download);
  form.onsubmit=event=>{
    event.preventDefault();
    const data={schema:'proposal/v1',uri:note.uri,hash:note.hash,project:project.value,
      head:options.find(item=>item.project===project.value).head,action:action.value,
      reason:reason.value,value:value.value,expires:new Date(Date.now()+86400000).toISOString()};
    const link=element('a');
    link.href=URL.createObjectURL(new Blob([JSON.stringify(data)],{type:'application/json'}));
    link.download='proposal.json';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  };
  return details;
}

async function openNote(uri, trigger) {
  history.replaceState(null,'','#note='+encodeURIComponent(uri));
  if (!$('inspector').contains(trigger)) noteTrigger = trigger;
  const request = ++noteRequest;
  $('inspector').hidden = false;
  $('inspector').scrollTop = 0;
  $('note-content').replaceChildren(element('p', 'Loading note…', 'muted'));
  $('inspector-heading').focus({ preventScroll: true });
  try {
    const note = await api('note', { uri });
    if (request !== noteRequest) return;
    selected = note.uri;
    updateHighlight();
    const metadata = element('details');
    metadata.append(
      element('summary', 'Metadata'),
      element('pre', JSON.stringify({ file: note.source === 'registry' ? 'registry.yaml' : note.rel_path, ...note.frontmatter, freshness: note.freshness }, null, 2)),
    );
    const { body, anchors } = renderBody(note);
    const content = [
      element('h3', note.title), element('code', note.uri, 'muted'),
      element('small', (labels.get(note.kind) ?? note.kind) + ' · ' + note.freshness.status, 'status ' + note.freshness.status),
    ];
    if (note.summary) content.push(element('p', note.summary));
    for (const detail of note.freshness.details) {
      content.push(element('small', [detail.project, detail.reason, detail.verified, detail.head || 'unknown'].join(' · '), 'muted'));
    }
    for (const finding of note.findings) {
      content.push(element('p', [finding.rule, 'line '+finding.line, finding.status, finding.change, finding.revision, finding.head.slice(0, 12)].join(' · ')));
    }
    if (note.answer) {
      content.push(element('h3','Local KB · '+note.answer.limit+' tokens'),element('pre',note.answer.text));
      if(note.answer.diff) content.push(element('pre',note.answer.diff));
    } else content.push(element('small','No matching Local KB answer','muted'));
    if(Array.isArray(note.frontmatter.consumers)) content.push(element('p','Consumers · '+note.frontmatter.consumers.join(', ')));
    if(note.decisions.length) {
      const history=element('section',null,'proposal');
      const select=element('select');
      select.setAttribute('aria-label','Decision source');
      for(const name of new Set(['All sources',...note.decisions.map(row=>row.source)])) select.append(element('option',name));
      const list=element('div');
      select.onchange=()=>list.replaceChildren(...note.decisions.filter(row=>!select.selectedIndex||row.source===select.value)
        .map(row=>element('p',[row.at,row.source,row.author,row.action,row.reason,row.head.slice(0,12)].join(' · '))));
      select.onchange();
      history.append(element('h3','Decision history'),select,list,element('small','Export a new proposal to supersede an earlier decision.'));
      content.push(history);
    }
    content.push(proposalForm(note),metadata);
    if (note.body) content.push(body);
    content.push(renderRefs('Outgoing links', note.outgoing, 'No outgoing links.'));
    content.push(renderRefs('Backlinks', note.incoming, 'No backlinks.'));
    $('note-content').replaceChildren(...content);
    const anchor = anchors.get(note.section);
    if (anchor) $('inspector').scrollTop += anchor.getBoundingClientRect().top - $('inspector').getBoundingClientRect().top;
  } catch (error) {
    if (request === noteRequest) $('note-content').replaceChildren(element('p', error.message, 'error'));
  }
}

function closeNote() {
  history.replaceState(null,'',location.pathname+location.search);
  noteRequest++;
  selected = undefined;
  $('inspector').hidden = true;
  updateHighlight();
  if (noteTrigger?.isConnected && !noteTrigger.closest('[hidden]')) noteTrigger.focus();
}

const theme = $('theme');
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
const activeTheme = () => document.documentElement.dataset.theme ?? (systemTheme.matches ? 'dark' : 'light');
function updateThemeButton() {
  theme.textContent = activeTheme() === 'dark' ? 'Light mode' : 'Dark mode';
  theme.setAttribute('aria-label', 'Switch to ' + theme.textContent.toLowerCase());
}
try {
  const saved = localStorage.getItem('kb-studio-theme');
  if (['light', 'dark'].includes(saved)) document.documentElement.dataset.theme = saved;
} catch {}
updateThemeButton();
systemTheme.addEventListener('change', updateThemeButton);
theme.addEventListener('click', () => {
  document.documentElement.dataset.theme = activeTheme() === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('kb-studio-theme', activeTheme()); } catch {}
  updateThemeButton();
});

const tabs = [...document.querySelectorAll('.tabs button')];
for (const tab of tabs) tab.addEventListener('click', () => {
  for (const other of tabs) {
    other.setAttribute('aria-pressed', other === tab);
    $(other.dataset.view + '-view').hidden = other !== tab;
  }
  if (tab.dataset.view === 'search') updateSearch();
});

$('graph-kind').addEventListener('change', drawGraph);
$('zoom-out').addEventListener('click', () => { zoom = Math.max(.5, zoom - .25); updateZoom(); });
$('zoom-in').addEventListener('click', () => { zoom = Math.min(2, zoom + .25); updateZoom(); });
$('zoom-reset').addEventListener('click', () => { zoom = 1; updateZoom(); });
$('close-note').addEventListener('click', closeNote);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !$('inspector').hidden) closeNote();
});
let debounce;
for (const id of ['query', 'search-kind', 'search-project']) $(id).addEventListener('input', () => {
  searchRequest++;
  clearTimeout(debounce);
  debounce = setTimeout(updateSearch, 140);
});

async function refresh(force = false) {
  $('refresh').disabled = true;
  try {
    graph = await api('graph', force ? { refresh: '1' } : undefined);
    const options = new Map([...kinds, ...graph.nodes.filter((node) => !kinds.has(node.kind)).map((node) => [node.kind, node.kind])]);
    fillSelect($('graph-kind'), 'All kinds', options);
    fillSelect($('search-kind'), 'All kinds', options);
    drawGraph();
    renderOverview(await api('overview'));
    $('startup-error').hidden = true;
  } catch (error) {
    $('vault-name').textContent = 'Vault unavailable';
    $('startup-error').textContent = error.message;
    $('startup-error').hidden = false;
  } finally {
    $('refresh').disabled = false;
  }
}
$('refresh').addEventListener('click', () => refresh(true));
refresh().then(()=>{
  const uri=new URLSearchParams(location.hash.slice(1)).get('note');
  if(uri?.startsWith('kb://')) openNote(uri,$('refresh'));
});
