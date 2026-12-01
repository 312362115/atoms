'use strict';

const hotspot = (label, target, x, y, width, height) => ({ label, target, x, y, width, height });
const shotSize = [1527, 924];
const homeSize = [1521, 920];

const frames = [
  { id:'home', group:'起点', title:'首页', file:'01-home', size:homeSize, text:'已登录首页的原始布局，包含工作区导航、提示词输入区和最近项目。', links:[hotspot('输入应用需求','compose',538,474,707,108),hotspot('打开项目列表','projects',8,166,254,37),hotspot('查看模板','templates',430,899,65,21),hotspot('重开活动预算计算器','desktop',10,366,228,32)] },
  { id:'compose', group:'起点', title:'提示词与构建模式', file:'02-compose', size:homeSize, text:'输入后发送按钮变为可用。构建与计划是原产品的两个入口。', links:[hotspot('直接构建','building',1197,443,37,37),hotspot('使用通用构建模式','building',1082,490,247,61),hotspot('查看计划流程','plan',1082,552,247,61),hotspot('返回首页','home',7,96,254,35),hotspot('查看模板','templates',434,753,58,45)] },
  { id:'templates', group:'起点', title:'模板选择', file:'03-templates', text:'模板引导弹窗，保留原始模板卡片、标题、关闭按钮与背景遮罩。', links:[hotspot('关闭模板','home',1258,103,37,38),hotspot('从模板开始填写需求','compose',253,195,1022,488),hotspot('浏览其他起点','home',677,759,174,52)] },
  { id:'projects', group:'起点', title:'项目列表与重开', file:'04-projects', size:homeSize, text:'从项目卡重新打开既有应用，恢复对应工作台。', links:[hotspot('打开活动预算计算器','desktop',302,247,380,280),hotspot('打开此前的失败项目','runtime-error',694,247,380,280),hotspot('返回首页','home',7,94,254,38)] },
  { id:'building', group:'构建工作台', title:'首次构建中', render:'building', text:'目标产物尚未就绪时，在聊天侧展示阶段与步骤，在产物侧给出等待反馈。基于 Atoms 工作台比例补绘。', links:[hotspot('展开活动卡参考','activity',57,194,320,40),hotspot('查看构建完成的示意','desktop',655,359,768,271),hotspot('查看失败分支','runtime-error',430,844,45,55)] },
  { id:'activity', group:'构建工作台', title:'智能体活动卡展开', file:'05-activity', text:'Alex 的实际活动记录，展示读文件、终端与图像生成条目。此记录来自首次构建失败的实测项目。', links:[hotspot('收起活动卡','runtime-error',58,129,152,43),hotspot('回到计划卡','plan',13,14,129,31),hotspot('查看可用产物','desktop',498,44,1020,870)] },
  { id:'plan', group:'构建工作台', title:'计划与问答卡', file:'13-plan', text:'计划模式实测对话，保留已提交问答与已批准计划的聊天消息。', links:[hotspot('查看任务执行活动','activity',59,507,416,55),hotspot('进入构建状态','building',380,740,100,55)] },
  { id:'desktop', group:'构建工作台', title:'桌面运行预览', file:'06-desktop', text:'左侧对话和版本卡，右侧是预算应用。包含设备切换、刷新、版本历史与源码入口。', links:[hotspot('版本历史','history',414,4,39,36),hotspot('查看源码','source',606,3,30,39),hotspot('切换手机预览','mobile',849,3,45,39),hotspot('查看保存失败的状态','save-error',580,295,308,48),hotspot('回到项目列表','projects',15,4,159,37)] },
  { id:'mobile', group:'构建工作台', title:'手机运行预览', file:'07-mobile', text:'原产品工作台内的手机预览，预算行由桌面的横排变为纵向卡片。', links:[hotspot('切回桌面预览','desktop',848,3,50,39),hotspot('查看源码','source',606,3,30,39),hotspot('查看独立窄屏工作台稿','narrow',810,105,382,749)] },
  { id:'source', group:'构建工作台', title:'源码树与文件阅读', file:'08-source', text:'项目文件树、打开的 Index.tsx、编辑器标签和代码区采用已加载原画板。', links:[hotspot('返回预览','desktop',499,3,72,39),hotspot('查看版本历史','history',414,3,38,39)] },
  { id:'runtime-error', group:'构建工作台', title:'模型请求失败', file:'12-error', text:'原产品错误提示和继续入口。右侧保留实测时的加载状态。', links:[hotspot('查看已执行步骤','activity',59,494,148,39),hotspot('模拟重试','building',14,757,467,49),hotspot('回到项目列表','projects',13,4,137,37)] },
  { id:'history', group:'版本与恢复', title:'版本历史面板', file:'09-history', text:'保留 v1 至 v4、选中版本、预览缩略图及历史版本的恢复操作。', links:[hotspot('关闭历史','desktop',423,8,36,38),hotspot('预览 V1','historical',16,512,365,96),hotspot('恢复 V1','restore',396,583,62,38),hotspot('再次应用 V2','restored-v2',396,464,62,36)] },
  { id:'restore', group:'版本与恢复', title:'恢复确认弹窗', file:'10-restore', text:'原产品恢复确认，包含时间、保留历史的说明，以及预览、取消及确认。', links:[hotspot('预览目标版本','historical',553,498,100,38),hotspot('取消恢复','history',840,498,66,37),hotspot('确认恢复 V1','restored-v1',907,498,68,37),hotspot('关闭确认','history',962,370,32,29)] },
  { id:'historical', group:'版本与恢复', title:'历史版本运行预览', file:'11-historical', text:'选中 V1 后展示旧版绿色产物和非最新版本提示，历史预览从独立数据开始。', links:[hotspot('恢复到此版本','restore',1439,4,83,37),hotspot('回到历史列表','history',413,3,39,39),hotspot('返回当前预览','desktop',15,4,158,37)] },
  { id:'restored-v1', group:'版本与恢复', title:'V1 恢复后的当前工作台', render:'restored-v1', text:'补绘 PRD 验收节点。历史追加 V3，V1 的绿色界面成为当前预览，预算数据保留。', links:[hotspot('再次应用 V2','restored-v2',61,306,427,50),hotspot('返回版本历史','history',409,2,46,40),hotspot('回到桌面预览','desktop',503,2,72,40)] },
  { id:'restored-v2', group:'版本与恢复', title:'V2 再次应用完成', file:'14-restore-complete', text:'原产品实测 V4 和重新应用 V2 后的深蓝预览。分类小计与已有预算行再次可见。', links:[hotspot('查询版本历史','history',414,3,38,39),hotspot('打开源码','source',604,3,31,40),hotspot('回到项目列表','projects',14,4,150,36)] },
  { id:'save-error', group:'Demo 补充状态', title:'预算编辑未保存', render:'save-error', text:'补绘 PRD 的持久化失败场景。已输入的金额留在预览，用户可重试保存。', links:[hotspot('重试保存','save-success',1348,440,90,40),hotspot('打开项目源码','source',584,3,50,40)] },
  { id:'save-success', group:'Demo 补充状态', title:'预算重试保存成功', render:'save-success', text:'重试成功后，金额 ¥70.00 保留，保存状态更新，当前源码版本仍为 V2。', links:[hotspot('查看未保存状态','save-error',565,420,880,64),hotspot('打开项目源码','source',584,3,50,40)] },
  { id:'no-access', group:'Demo 补充状态', title:'匿名工作区不可访问', render:'no-access', text:'补绘从另一匿名工作区访问项目直链的反馈。仅提供回到当前工作区的入口。', links:[hotspot('返回当前工作区','projects',695,505,138,45)] },
  { id:'narrow', group:'Demo 补充状态', title:'390 px 窄屏工作台', render:'narrow', size:[390,844], text:'按 PRD 补绘整个工作台窄屏布局。原产品工作台内的手机运行效果见「手机运行预览」。', links:[hotspot('查看对话参考','activity',2,58,127,40),hotspot('查看源码参考','source',260,58,128,40)] },
];

const byId = new Map(frames.map(frame => [frame.id, frame]));
const $ = id => document.getElementById(id);
const viewport = $('viewport');
const artboard = $('artboard');
const drawn = $('drawn');
const hotspotLayer = $('hotspots');
let current;
let original = false;
let show = false;

function chrome(chat, preview) {
  return `<div class="mock">
    <header class="mock-header"><div class="mock-title"><strong>◐　活动预算计算器</strong><span>↶　 «</span></div><div class="mock-tools"><b>◎ 预览</b><span>▦</span><span>‹/›</span><span>⋯</span></div><div class="mock-share">◉　分享　　发布</div></header>
    <div class="mock-body"><div class="mock-chat">${chat}</div><div class="mock-preview">${preview}</div></div>
  </div>`;
}

function composer(active) {
  return `<div class="mock-input"><span>${active ? '构建中，可以先编辑需求草稿' : '让智能体团队实现你的想法'}</span><div class="mock-input-controls"><span>＋</span><b>${active ? '■' : '↑'}</b></div></div>`;
}

function budget(amount, blue = false, saveState = '') {
  const notices = {
    failed: '<div class="save-notice"><div><strong>预算未保存</strong><p>当前输入已保留。重新打开项目时会读取上次保存的数据。</p></div><b>重试保存</b></div>',
    saved: '<div class="save-notice saved"><div><strong>预算已保存</strong><p>重新打开项目后可继续查看本次编辑。</p></div></div>',
  };
  return `<article class="budget-sheet"><h3>▣ 活动预算台（实测重试）</h3>
    <div class="budget-total ${blue ? 'blue' : ''}"><span>预算总价</span><b>¥${amount}.00</b></div>
    <table class="budget-rows"><thead><tr><th>名称</th><th>分类</th><th>数量</th><th>单价（元）</th><th>小计</th></tr></thead>
    <tbody><tr><td data-field="名称">场地测试</td><td data-field="分类">场地</td><td data-field="数量">2</td><td data-field="单价（元）">${amount / 2}</td><td data-field="小计">¥${amount}.00</td></tr></tbody></table>
    <span class="budget-add ${blue ? 'blue' : ''}">＋ 新增项目</span>
    ${notices[saveState] || ''}
  </article>`;
}

function savingExample(saveState) {
  return chrome(
    `<div class="mock-agent"><span class="mock-avatar">M</span><div><p>Mike　|　团队领导</p>预算工具已保存为当前版本。<div class="mock-version"><strong>版本 2</strong><br>新增分类小计与深蓝强调</div></div></div>${composer(false)}`,
    budget(70, true, saveState));
}

const drawings = {
  building: () => chrome(
    `<div class="chat-bubble">做一个活动预算计算器，支持新增和删除项目、实时总价和数据保存。</div>
    <div class="mock-agent"><span class="mock-avatar">M</span><div><p>Mike　|　团队领导</p><strong>已处理 2 步　⌃</strong><ol><li>已提取新增项目、金额计算和数据保存需求</li><li>已将构建任务交给 Alex</li></ol></div></div>
    <div class="mock-agent"><span class="mock-avatar blue">A</span><div><p>Alex　|　工程师</p><strong>正在生成应用</strong></div></div>${composer(true)}`,
    `<div class="mock-skeleton" aria-hidden="true"><div class="skeleton-line"></div><div class="skeleton-cards"><i></i><i></i><i></i><i></i><i></i><i></i></div></div>
    <div class="mock-progress"><i class="mock-spin" aria-hidden="true"></i><strong>正在准备预览</strong><small>目标产物通过运行检查后会在这里显示。</small></div>`),
  'restored-v1': () => chrome(
    `<div class="chat-bubble">从版本 v1 恢复</div><div class="mock-agent"><span class="mock-avatar">M</span><div><p>Mike　|　团队领导</p>已从版本 v1 恢复<div class="mock-version"><strong>版本 3</strong><br>已从版本 v1 恢复</div><div class="mock-version">重新应用版本 2</div></div></div>${composer(false)}`,
    budget(60)),
  'save-error': () => savingExample('failed'),
  'save-success': () => savingExample('saved'),
  'no-access': () => `<div class="mock access-shell"><section class="access-panel"><span class="mark" aria-hidden="true">◐</span><h3>项目不可访问</h3><p>此项目不属于当前工作区。</p><b>返回当前工作区</b></section></div>`,
  narrow: () => `<div class="mock phone-shell"><header>◐　活动预算计算器</header><div class="phone-tabs"><span>对话</span><span class="on">预览</span><span>源码</span></div>${budget(60, true)}</div>`,
};

function drawCatalog() {
  const nav = $('frame-nav');
  let section;
  let group;
  frames.forEach((frame, index) => {
    if (group !== frame.group) {
      group = frame.group;
      section = document.createElement('section');
      const title = document.createElement('h2');
      title.textContent = group;
      section.append(title);
      nav.append(section);
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.frame = frame.id;
    const number = document.createElement('span');
    number.className = 'ordinal';
    number.setAttribute('aria-hidden', 'true');
    number.textContent = String(index + 1).padStart(2, '0');
    button.append(number, document.createTextNode(frame.title));
    button.addEventListener('click', () => navigate(frame.id));
    section.append(button);
  });
  const screenshotCount = frames.filter(frame => frame.file).length;
  $('studio-count').textContent = `${screenshotCount} 屏 Edge 原始画板 · ${frames.length - screenshotCount} 屏流程补稿`;
}

function navigate(id) {
  if (!byId.has(id)) return;
  if (location.hash.slice(1) !== id) history.pushState(null, '', `#${id}`);
  render(id);
}

function render(id) {
  current = byId.get(id) || frames[0];
  const index = frames.indexOf(current);
  const [width, height] = current.size || shotSize;
  artboard.style.setProperty('--native-width', `${width}px`);
  artboard.style.setProperty('--native-height', `${height}px`);
  artboard.style.setProperty('--native-ratio', `${width} / ${height}`);
  artboard.style.setProperty('--aspect-number', String(width / height));
  $('frame-title').textContent = current.title;
  $('frame-group').textContent = current.group;
  $('frame-basis').textContent = current.file ? 'Edge 原始画板' : 'PRD 流程补稿';
  $('frame-size').textContent = `${width} × ${height} px`;
  $('frame-description').textContent = current.text;
  $('page-number').textContent = `${index + 1} / ${frames.length}`;
  $('previous').disabled = index === 0;
  $('next').disabled = index === frames.length - 1;

  const image = $('frame-image');
  const source = $('source-image');
  image.hidden = source.hidden = !current.file;
  drawn.hidden = Boolean(current.file);
  if (current.file) {
    image.src = source.href = `frames/${current.file}.jpg`;
    image.alt = `Atoms ${current.title}原始界面`;
    image.width = width;
    image.height = height;
    drawn.replaceChildren();
  } else {
    drawn.innerHTML = drawings[current.render]();
  }

  hotspotLayer.replaceChildren();
  $('connections').replaceChildren();
  for (const link of current.links) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'hotspot';
    button.setAttribute('aria-label', link.label);
    const label = document.createElement('span');
    label.textContent = link.label;
    button.append(label);
    Object.assign(button.style, { left:`${link.x / width * 100}%`, top:`${link.y / height * 100}%`, width:`${link.width / width * 100}%`, height:`${link.height / height * 100}%` });
    button.addEventListener('click', () => navigate(link.target));
    hotspotLayer.append(button);

    const accessible = document.createElement('button');
    accessible.type = 'button';
    accessible.textContent = link.label;
    accessible.addEventListener('click', () => navigate(link.target));
    $('connections').append(accessible);
  }

  for (const button of $('frame-nav').querySelectorAll('[data-frame]')) {
    if (button.dataset.frame === current.id) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if (window.matchMedia('(max-width: 620px)').matches) {
    $('frame-nav').classList.remove('open');
    $('mobile-index').setAttribute('aria-expanded', 'false');
  }
  viewport.scrollTo({ left:0, top:0 });
  updateScale();
}

function updateScale() {
  if (!current) return;
  const [width] = current.size || shotSize;
  artboard.style.setProperty('--draw-scale', artboard.clientWidth / width);
}

function chooseView(value) {
  original = value;
  viewport.classList.toggle('original', original);
  $('fit').setAttribute('aria-pressed', String(!original));
  $('actual').setAttribute('aria-pressed', String(original));
  updateScale();
}

function step(offset) {
  const target = frames[frames.indexOf(current) + offset];
  if (target) navigate(target.id);
}

drawCatalog();
$('fit').addEventListener('click', () => chooseView(false));
$('actual').addEventListener('click', () => chooseView(true));
$('show-hotspots').addEventListener('click', () => {
  show = !show;
  hotspotLayer.classList.toggle('show', show);
  $('show-hotspots').setAttribute('aria-pressed', String(show));
});
$('previous').addEventListener('click', () => step(-1));
$('next').addEventListener('click', () => step(1));
$('mobile-index').addEventListener('click', () => {
  const open = $('frame-nav').classList.toggle('open');
  $('mobile-index').setAttribute('aria-expanded', String(open));
});
window.addEventListener('hashchange', () => render(location.hash.slice(1)));
window.addEventListener('popstate', () => render(location.hash.slice(1)));
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || !['[', ']'].includes(event.key)) return;
  event.preventDefault();
  step(event.key === '[' ? -1 : 1);
});
new ResizeObserver(updateScale).observe(artboard);
render(location.hash.slice(1));
