// #region landing + project list
/** Landing page: existing projects beside the create-project wizard. */
// #region onboarding guide
const GUIDE_PAGE_KEYS = [
  { eyebrow: 'guide.page1.eyebrow', benefit: 'guide.page1.benefit', title: 'guide.page1.title', lead: 'guide.page1.lead', bullets: ['guide.page1.b1', 'guide.page1.b2', 'guide.page1.b3'], visual: 'node' },
  { eyebrow: 'guide.page2.eyebrow', benefit: 'guide.page2.benefit', title: 'guide.page2.title', lead: 'guide.page2.lead', bullets: ['guide.page2.b1', 'guide.page2.b2', 'guide.page2.b3'], visual: 'git' },
  { eyebrow: 'guide.page3.eyebrow', benefit: 'guide.page3.benefit', title: 'guide.page3.title', lead: 'guide.page3.lead', bullets: ['guide.page3.b1', 'guide.page3.b2', 'guide.page3.b3'], visual: 'dag' },
  { eyebrow: 'guide.page4.eyebrow', benefit: 'guide.page4.benefit', title: 'guide.page4.title', lead: 'guide.page4.lead', bullets: ['guide.page4.b1', 'guide.page4.b2', 'guide.page4.b3'], visual: 'execute' },
  { eyebrow: 'guide.page5.eyebrow', benefit: 'guide.page5.benefit', title: 'guide.page5.title', lead: 'guide.page5.lead', bullets: ['guide.page5.b1', 'guide.page5.b2', 'guide.page5.b3'], visual: 'scheduler' },
  { eyebrow: 'guide.page6.eyebrow', benefit: 'guide.page6.benefit', title: 'guide.page6.title', lead: 'guide.page6.lead', bullets: ['guide.page6.b1', 'guide.page6.b2', 'guide.page6.b3'], visual: 'cluster' },
  { eyebrow: 'guide.arch.eyebrow', benefit: 'guide.arch.benefit', title: 'guide.arch.title', lead: 'guide.arch.lead', bullets: ['guide.arch.b1', 'guide.arch.b2', 'guide.arch.b3', 'guide.arch.b4'], visual: 'architecture' },
  { eyebrow: 'guide.demo.eyebrow', benefit: 'guide.demo.benefit', title: 'guide.demo.title', lead: 'guide.demo.lead', bullets: ['guide.demo.b1', 'guide.demo.b2', 'guide.demo.b3', 'guide.demo.b4'], visual: 'workspaceDemo' },
  { eyebrow: 'guide.page7.eyebrow', benefit: 'guide.page7.benefit', title: 'guide.page7.title', lead: 'guide.page7.lead', bullets: ['guide.page7.b1', 'guide.page7.b2', 'guide.page7.b3'], visual: 'review' },
  { eyebrow: 'guide.page8.eyebrow', benefit: 'guide.page8.benefit', title: 'guide.page8.title', lead: 'guide.page8.lead', bullets: ['guide.page8.b1', 'guide.page8.b2', 'guide.page8.b3', 'guide.page8.b4'], visual: 'loop' },
];

function GuideSvg(t, children, viewBox) {
  return h(
    'svg',
    { className: 'rl-guide-svg', viewBox: viewBox || '0 0 520 360', role: 'img', 'aria-label': t('guide.visual') },
    ...children,
  );
}
function GuideNode(key, x, y, w, height, label, sub, accent, delay, motion) {
  return h(
    'g',
    { key, className: 'rl-guide-rise' + (motion ? ' ' + motion : ''), style: { animationDelay: delay || '0s' } },
    h('rect', {
      x, y, width: w, height, rx: 10,
      className: 'rl-guide-box' + (accent ? ' rl-guide-box-accent' : ''),
    }),
    h('text', { x: x + w / 2, y: y + height / 2 - (sub ? 2 : -4), textAnchor: 'middle', className: 'rl-guide-label' }, label),
    sub
      ? h('text', { x: x + w / 2, y: y + height / 2 + 14, textAnchor: 'middle', className: 'rl-guide-sub' }, sub)
      : null,
  );
}
function GuideLink(key, d, delay) {
  return h('path', {
    key,
    d,
    className: 'rl-guide-line rl-guide-flow rl-guide-fade',
    style: { animationDelay: delay || '0s' },
  });
}
function GuideDot(key, cx, cy, r, kind, delay) {
  return h('circle', {
    key,
    cx, cy, r,
    className: 'rl-guide-token rl-guide-pulse' + (kind ? ' rl-guide-token-' + kind : ''),
    style: { animationDelay: delay || '0s' },
  });
}
function GuideMotionDot(key, path, dur, begin) {
  return h(
    'circle',
    { key, r: 4, className: 'rl-guide-token rl-guide-motion-dot' },
    h('animateMotion', {
      dur: dur || '5s',
      begin: begin || '0s',
      repeatCount: 'indefinite',
      path,
    }),
  );
}
function GuideVisualNode(t) {
  return GuideSvg(t, [
    GuideNode('q', 28, 96, 172, 100, t('guide.label.question'), t('guide.label.goal'), false, '0s'),
    GuideLink('l1', 'M202 146 C236 146 244 146 282 146', '0.25s'),
    h('circle', { key: 'orbit-ring', cx: 386, cy: 126, r: 112, className: 'rl-guide-orbit-ring', style: { transformOrigin: '386px 126px' } }),
    GuideNode('n', 286, 42, 200, 168, t('guide.label.node'), t('guide.label.constraint'), true, '0.35s', 'rl-guide-breathe'),
    h('g', { key: 'agent-orbit', className: 'rl-guide-orbit', style: { transformOrigin: '386px 126px' } },
      h('circle', { cx: 386, cy: 14, r: 5, className: 'rl-guide-token rl-guide-pulse' }),
    ),
    GuideNode('code', 286, 230, 60, 34, t('guide.label.codeOnly'), '', false, '0.15s', 'rl-guide-emit'),
    GuideNode('report', 354, 230, 60, 34, t('guide.label.report'), '', false, '0.55s', 'rl-guide-emit'),
    GuideNode('next', 422, 230, 68, 34, t('guide.label.next'), '', true, '0.95s', 'rl-guide-emit'),
    h('text', { key: 'output-label', x: 386, y: 300, textAnchor: 'middle', className: 'rl-guide-sub' }, t('guide.label.code') + ' → ' + t('guide.label.next')),
    GuideMotionDot('m1', 'M386 14 C414 48 438 88 438 126 C438 166 414 204 386 238 C358 204 334 166 334 126 C334 88 358 48 386 14', '6s', '0s'),
    GuideMotionDot('m2', 'M386 14 C414 48 438 88 438 126 C438 166 414 204 386 238 C358 204 334 166 334 126 C334 88 358 48 386 14', '6s', '3s'),
  ]);
}
function GuideVisualGit(t) {
  return GuideSvg(t, [
    GuideNode('repo', 24, 104, 150, 76, t('guide.label.repo'), t('guide.label.code'), true, '0s'),
    GuideLink('l1', 'M176 142 C214 142 218 84 252 84', '0.2s'),
    GuideLink('l2', 'M176 142 C214 142 218 180 252 180', '0.3s'),
    GuideLink('l3', 'M176 142 C214 142 218 280 252 280', '0.4s'),
    GuideNode('w1', 256, 52, 218, 64, t('guide.label.worktree') + ' A', t('guide.label.commit'), false, '0.35s', 'rl-guide-float'),
    GuideNode('w2', 256, 148, 218, 64, t('guide.label.worktree') + ' B', t('guide.label.commit'), false, '0.5s', 'rl-guide-float'),
    GuideNode('w3', 256, 244, 218, 64, t('guide.label.worktree') + ' C', t('guide.label.commit'), false, '0.65s', 'rl-guide-float'),
    GuideDot('d1', 454, 84, 6, 'success', '0.9s'),
    GuideDot('d2', 454, 180, 6, 'success', '1.0s'),
    GuideDot('d3', 454, 276, 6, 'success', '1.1s'),
    h('circle', { key: 'seq1', cx: 340, cy: 84, r: 4, className: 'rl-guide-token rl-guide-seq', style: { animationDelay: '0.4s' } }),
    h('circle', { key: 'seq2', cx: 340, cy: 180, r: 4, className: 'rl-guide-token rl-guide-seq', style: { animationDelay: '1.2s' } }),
    h('circle', { key: 'seq3', cx: 340, cy: 276, r: 4, className: 'rl-guide-token rl-guide-seq', style: { animationDelay: '2.0s' } }),
    GuideMotionDot('mg1', 'M176 142 C214 142 218 84 256 84', '4s', '0s'),
    GuideMotionDot('mg2', 'M176 142 C214 142 218 180 256 180', '4.5s', '1s'),
  ]);
}
function GuideVisualDag(t) {
  return GuideSvg(t, [
    GuideNode('root', 208, 24, 104, 58, t('guide.label.root'), t('guide.label.done'), true, '0s', 'rl-guide-breathe'),
    GuideLink('e1', 'M260 84 C260 118 150 112 150 146', '0.25s'),
    GuideLink('e2', 'M260 84 C260 118 370 112 370 146', '0.35s'),
    GuideNode('c1', 82, 150, 136, 62, t('guide.label.child') + ' 1', t('guide.label.running'), false, '0.45s', 'rl-guide-breathe'),
    GuideNode('c2', 302, 150, 136, 62, t('guide.label.child') + ' 2', t('guide.label.planned'), false, '0.55s'),
    GuideLink('e3', 'M150 214 C150 248 248 242 248 284', '0.75s'),
    GuideNode('g1', 190, 286, 124, 54, t('guide.label.grandchild'), '', false, '0.9s', 'rl-guide-pulse'),
    h('text', { x: 346, y: 276, textAnchor: 'middle', className: 'rl-guide-sub' }, t('guide.label.parallel')),
    GuideMotionDot('md1', 'M260 82 C260 118 150 112 150 150', '5s', '0s'),
    GuideMotionDot('md2', 'M370 82 C370 118 370 112 370 150', '5.5s', '1.2s'),
  ]);
}
function GuideVisualExecute(t) {
  return GuideSvg(t, [
    GuideNode('node', 24, 110, 138, 88, t('guide.label.node'), t('guide.label.running'), true, '0s'),
    GuideLink('l1', 'M164 154 C194 154 198 154 226 154', '0.2s'),
    GuideNode('worker', 230, 82, 152, 112, t('guide.label.worker'), t('guide.label.code'), false, '0.35s', 'rl-guide-float'),
    h('rect', { x: 252, y: 154, width: 106, height: 8, rx: 4, className: 'rl-guide-track' }),
    h('rect', { x: 252, y: 154, width: 106, height: 8, rx: 4, className: 'rl-guide-progress' }),
    GuideLink('l2', 'M384 138 C412 138 418 118 442 118', '0.55s'),
    GuideNode('report', 400, 82, 94, 64, t('guide.label.report'), '', false, '0.7s', 'rl-guide-emit'),
    h('circle', { cx: 442, cy: 250, r: 28, className: 'rl-guide-clock' }),
    h('path', { d: 'M442 250 L442 232', className: 'rl-guide-line rl-guide-clock-hand' }),
    h('text', { x: 442, y: 296, textAnchor: 'middle', className: 'rl-guide-sub' }, t('guide.label.timebox')),
    GuideMotionDot('me1', 'M164 154 C194 154 198 154 226 154', '3.5s', '0s'),
    GuideMotionDot('me2', 'M384 138 C412 138 418 118 442 118', '4s', '1.5s'),
  ]);
}
function GuideVisualScheduler(t) {
  return GuideSvg(t, [
    GuideNode('p1', 18, 38, 120, 52, t('guide.label.planned') + ' 1', 'gpu=1', false, '0s'),
    GuideNode('p2', 18, 108, 120, 52, t('guide.label.planned') + ' 2', 'gpu=1', false, '0.1s'),
    GuideNode('p3', 18, 178, 120, 52, t('guide.label.planned') + ' 3', 'gpu=1', false, '0.2s'),
    GuideLink('q1', 'M140 64 C176 64 174 136 204 136', '0.3s'),
    GuideLink('q2', 'M140 134 C176 134 178 136 204 136', '0.35s'),
    GuideLink('q3', 'M140 204 C176 204 178 136 204 136', '0.4s'),
    GuideNode('sched', 206, 102, 120, 70, t('guide.label.scheduler'), t('guide.label.queue'), true, '0.45s'),
    GuideLink('r1', 'M328 136 C354 136 356 86 380 86', '0.6s'),
    GuideLink('r2', 'M328 136 C354 136 356 190 380 190', '0.7s'),
    GuideNode('run1', 384, 52, 116, 68, t('guide.label.running'), 'slot 1', false, '0.8s', 'rl-guide-breathe'),
    GuideNode('run2', 384, 156, 116, 68, t('guide.label.running'), 'slot 2', false, '0.9s', 'rl-guide-breathe'),
    GuideNode('wait', 18, 286, 120, 48, t('guide.label.waiting'), t('guide.label.queue'), false, '1.0s'),
    h('text', { x: 270, y: 290, textAnchor: 'middle', className: 'rl-guide-sub' }, t('guide.label.quota') + ' · 2'),
    h('circle', { key: 'qd1', cx: 158, cy: 112, r: 4, className: 'rl-guide-queue-dot' }),
    h('circle', { key: 'qd2', cx: 158, cy: 150, r: 4, className: 'rl-guide-queue-dot', style: { animationDelay: '0.8s' } }),
    h('circle', { key: 'qd3', cx: 158, cy: 188, r: 4, className: 'rl-guide-queue-dot', style: { animationDelay: '1.6s' } }),
    GuideMotionDot('ms1', 'M140 134 C176 134 178 136 204 136', '3s', '0s'),
    GuideMotionDot('ms2', 'M328 136 C354 136 356 86 380 86', '3.6s', '0.8s'),
  ]);
}
function GuideVisualCluster(t) {
  return GuideSvg(t, [
    GuideNode('control', 18, 132, 132, 72, t('guide.label.control'), 'DSH', false, '0s'),
    GuideLink('l1', 'M152 168 C180 168 186 168 212 168', '0.2s'),
    h('circle', { key: 'coord-ring', cx: 272, cy: 168, r: 92, className: 'rl-guide-orbit-ring', style: { transformOrigin: '272px 168px' } }),
    GuideNode('coord', 216, 122, 112, 92, t('guide.label.coordinator'), t('guide.label.lease'), true, '0.35s', 'rl-guide-breathe'),
    GuideLink('l2', 'M330 140 C360 140 360 62 388 62', '0.5s'),
    GuideLink('l3', 'M330 168 C360 168 360 168 388 168', '0.6s'),
    GuideLink('l4', 'M330 196 C360 196 360 274 388 274', '0.7s'),
    GuideNode('m1', 392, 34, 104, 58, t('guide.label.machine') + ' 1', t('guide.label.gpu') + ' ×2', false, '0.8s', 'rl-guide-float'),
    GuideNode('m2', 392, 138, 104, 58, t('guide.label.machine') + ' 2', t('guide.label.gpu') + ' ×2', false, '0.9s', 'rl-guide-float'),
    GuideNode('m3', 392, 244, 104, 58, t('guide.label.machine') + ' 3', t('guide.label.gpu') + ' ×2', false, '1.0s', 'rl-guide-float'),
    GuideNode('queue', 34, 276, 146, 48, t('guide.label.queue'), t('guide.label.waiting'), false, '1.1s'),
    GuideMotionDot('mc1', 'M330 168 C360 168 360 168 388 168', '3.8s', '0s'),
    GuideMotionDot('mc2', 'M330 140 C360 140 360 62 388 62', '4.5s', '1.2s'),
  ]);
}
function GuideVisualReview(t) {
  return GuideSvg(t, [
    GuideNode('done', 18, 54, 120, 70, t('guide.label.done'), t('guide.label.report'), true, '0s'),
    GuideLink('l1', 'M140 90 C172 90 174 90 202 90', '0.2s'),
    GuideNode('adv', 206, 40, 128, 100, t('guide.label.advisor'), t('guide.label.reviewer'), false, '0.35s', 'rl-guide-breathe'),
    h('rect', { key: 'scan', x: 216, y: 52, width: 108, height: 3, rx: 1, className: 'rl-guide-scan' }),
    GuideLink('l2', 'M336 80 C364 80 366 58 392 58', '0.5s'),
    GuideLink('l3', 'M336 100 C364 100 366 122 392 122', '0.6s'),
    GuideNode('p1', 396, 34, 98, 50, t('guide.label.proposal') + ' 1', '', false, '0.7s', 'rl-guide-emit'),
    GuideNode('p2', 396, 98, 98, 50, t('guide.label.proposal') + ' 2', '', false, '0.8s', 'rl-guide-emit'),
    GuideLink('l4', 'M272 142 C272 180 272 188 272 214', '0.9s'),
    GuideNode('you', 204, 218, 136, 68, t('guide.label.user'), t('guide.label.approve') + ' / ' + t('guide.label.reject'), true, '1.0s', 'rl-guide-pulse'),
    GuideLink('l5', 'M272 288 C272 314 272 318 272 330', '1.1s'),
    GuideMotionDot('mr1', 'M140 90 C172 90 174 90 202 90', '3.5s', '0s'),
    GuideMotionDot('mr2', 'M336 80 C364 80 366 58 392 58', '3.8s', '1.2s'),
  ]);
}
function GuideVisualLoop(t) {
  const steps = [
    ['goal', 220, 26, 86],
    ['node', 388, 104, 92],
    ['dag', 388, 224, 92],
    ['execute', 220, 286, 92],
    ['review', 52, 224, 92],
    ['merge', 52, 104, 92],
  ];
  const children = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    children.push(GuideNode(step[0], step[1], step[2], step[3], 56, t('guide.label.' + step[0]), '', index === 0, (index * 0.12) + 's'));
  }
  const links = [
    'M306 54 C350 54 356 76 388 104',
    'M434 160 C434 188 434 196 434 224',
    'M388 280 C350 306 306 314 220 314',
    'M220 342 C160 342 130 314 98 280',
    'M52 252 C52 210 52 180 52 160',
    'M98 132 C130 96 160 82 220 82',
  ];
  for (let index = 0; index < links.length; index += 1) {
    children.push(GuideLink('loop-' + index, links[index], (index * 0.12) + 0.2 + 's'));
  }
  children.push(h('circle', { cx: 260, cy: 185, r: 96, className: 'rl-guide-orbit-ring', style: { transformOrigin: '260px 185px' } }));
  children.push(h('g', { className: 'rl-guide-orbit', style: { transformOrigin: '260px 185px' } }, h('circle', { cx: 260, cy: 89, r: 5, className: 'rl-guide-token rl-guide-pulse' })));
  children.push(h('circle', { cx: 260, cy: 185, r: 50, className: 'rl-guide-center' }));
  children.push(h('text', { x: 260, y: 177, textAnchor: 'middle', className: 'rl-guide-label' }, t('guide.label.loop')));
  children.push(h('text', { x: 260, y: 197, textAnchor: 'middle', className: 'rl-guide-sub' }, '→ ' + t('guide.label.report')));
  children.push(GuideMotionDot('ml1', 'M260 89 C322 89 356 137 356 185 C356 233 322 281 260 281 C198 281 164 233 164 185 C164 137 198 89 260 89', '8s', '0s'));
  children.push(GuideMotionDot('ml2', 'M260 89 C322 89 356 137 356 185 C356 233 322 281 260 281 C198 281 164 233 164 185 C164 137 198 89 260 89', '8s', '4s'));
  return GuideSvg(t, children);
}
const ARCH_STEPS = [
  {
    title: 'guide.arch.step1.title',
    desc: 'guide.arch.step1.desc',
    nodes: ['user', 'ui', 'http', 'service', 'store', 'git', 'worktree'],
    links: ['user-ui', 'ui-http', 'http-service', 'service-store', 'store-git', 'git-worktree'],
    motion: ['user-ui'],
  },
  {
    title: 'guide.arch.step2.title',
    desc: 'guide.arch.step2.desc',
    nodes: ['runtime', 'worker', 'llm', 'worktree', 'store'],
    links: ['runtime-worker', 'worker-llm', 'worker-worktree', 'store-ui'],
    motion: ['runtime-worker'],
  },
  {
    title: 'guide.arch.step3.title',
    desc: 'guide.arch.step3.desc',
    nodes: ['worker', 'store', 'git', 'worktree'],
    links: ['worker-llm', 'worker-store', 'worker-worktree', 'store-ui'],
    motion: ['worker-store'],
  },
  {
    title: 'guide.arch.step4.title',
    desc: 'guide.arch.step4.desc',
    nodes: ['store', 'advisor', 'llm', 'scheduler'],
    links: ['store-advisor', 'advisor-llm', 'advisor-store', 'store-scheduler'],
    motion: ['store-advisor'],
  },
  {
    title: 'guide.arch.step5.title',
    desc: 'guide.arch.step5.desc',
    nodes: ['store', 'scheduler', 'pool', 'runtime'],
    links: ['store-scheduler', 'scheduler-pool', 'scheduler-runtime'],
    motion: ['store-scheduler'],
  },
  {
    title: 'guide.arch.step6.title',
    desc: 'guide.arch.step6.desc',
    nodes: ['scheduler', 'coord', 'fleet', 'nfs', 'worktree'],
    links: ['scheduler-coord', 'coord-fleet', 'fleet-nfs', 'worktree-nfs'],
    motion: ['scheduler-coord'],
  },
  {
    title: 'guide.arch.step7.title',
    desc: 'guide.arch.step7.desc',
    nodes: ['worker', 'llm', 'worktree', 'git', 'store'],
    links: ['runtime-worker', 'worker-llm', 'worker-worktree', 'git-worktree', 'store-git', 'worker-store'],
    motion: ['worker-worktree'],
  },
  {
    title: 'guide.arch.step8.title',
    desc: 'guide.arch.step8.desc',
    nodes: ['ui', 'http', 'service', 'store', 'git', 'repo'],
    links: ['store-ui', 'ui-http', 'http-service', 'service-git', 'git-repo'],
    motion: ['git-repo'],
  },
];

function ArchZone(key, x, y, w, height, label) {
  return h(
    'g',
    { key },
    h('rect', { x, y, width: w, height, rx: 12, className: 'rl-arch-zone' }),
    h('text', { x: x + 12, y: y + 18, textAnchor: 'start', className: 'rl-arch-zone-label' }, label),
  );
}
function ArchNode(id, x, y, w, height, label, sub, active) {
  return h(
    'g',
    { key: id, className: 'rl-arch-node-wrap' + (active ? ' rl-arch-node-wrap-active' : '') },
    h('rect', {
      x, y, width: w, height, rx: 8,
      className: 'rl-arch-node' + (active ? ' rl-arch-node-active' : ' rl-arch-node-dim'),
    }),
    h('text', { x: x + w / 2, y: y + height / 2 - (sub ? 2 : -4), textAnchor: 'middle', className: 'rl-arch-node-label' }, label),
    sub
      ? h('text', { x: x + w / 2, y: y + height / 2 + 13, textAnchor: 'middle', className: 'rl-arch-node-sub' }, sub)
      : null,
    active
      ? h('circle', { cx: x + w - 9, cy: y + 9, r: 3.5, className: 'rl-arch-active-dot' })
      : null,
  );
}
function ArchLink(id, d, active) {
  return h('path', {
    key: id,
    d,
    className: 'rl-arch-link' + (active ? ' rl-arch-link-active' : ''),
  });
}
function ArchitectureDiagram({ t, step }) {
  const current = ARCH_STEPS[step] || ARCH_STEPS[0];
  const activeNodes = new Set(current.nodes);
  const activeLinks = new Set(current.links);
  const nodes = [
    ['user', 20, 24, 120, 52, t('guide.arch.user'), t('guide.arch.userSub')],
    ['ui', 170, 24, 190, 52, t('guide.arch.ui'), t('guide.arch.uiSub')],
    ['http', 210, 100, 130, 36, t('guide.arch.http'), ''],
    ['service', 40, 194, 130, 46, t('guide.arch.service'), t('guide.arch.serviceSub')],
    ['store', 190, 188, 170, 62, t('guide.arch.store'), t('guide.arch.storeSub')],
    ['git', 380, 188, 120, 62, t('guide.arch.git'), t('guide.arch.gitSub')],
    ['worktree', 520, 188, 90, 62, t('guide.arch.worktree'), t('guide.arch.worktreeSub')],
    ['runtime', 40, 270, 160, 50, t('guide.arch.runtime'), t('guide.arch.runtimeSub')],
    ['scheduler', 220, 270, 120, 50, t('guide.arch.scheduler'), t('guide.arch.schedulerSub')],
    ['auto', 360, 270, 90, 50, t('guide.arch.auto'), t('guide.arch.autoSub')],
    ['pool', 470, 270, 140, 50, t('guide.arch.pool'), t('guide.arch.poolSub')],
    ['worker', 40, 458, 130, 48, t('guide.arch.worker'), t('guide.arch.workerSub')],
    ['advisor', 190, 458, 160, 48, t('guide.arch.advisor'), t('guide.arch.advisorSub')],
    ['llm', 370, 458, 140, 48, t('guide.arch.llm'), t('guide.arch.llmSub')],
    ['coord', 700, 160, 120, 68, t('guide.arch.coordinator'), t('guide.arch.coordSub')],
    ['fleet', 830, 90, 100, 130, t('guide.arch.fleet'), t('guide.arch.fleetSub')],
    ['nfs', 830, 250, 100, 56, t('guide.arch.nfs'), t('guide.arch.nfsSub')],
    ['repo', 650, 370, 180, 56, t('guide.arch.repo'), t('guide.arch.repoSub')],
  ];
  const links = [
    ['user-ui', 'M140 50 C156 50 160 50 170 50'],
    ['ui-http', 'M265 76 C265 88 270 90 275 100'],
    ['http-service', 'M275 136 C275 160 140 160 105 194'],
    ['service-store', 'M170 217 C180 217 184 217 190 217'],
    ['store-git', 'M360 217 C370 217 374 217 380 217'],
    ['git-worktree', 'M500 217 C510 217 512 217 520 217'],
    ['service-git', 'M170 217 C270 240 320 230 380 217'],
    ['git-repo', 'M500 250 C560 320 620 380 650 398'],
    ['store-scheduler', 'M275 250 C275 260 275 264 280 270'],
    ['scheduler-pool', 'M340 295 C390 295 425 295 470 295'],
    ['scheduler-runtime', 'M220 295 C212 295 208 295 200 295'],
    ['runtime-worker', 'M110 320 C110 370 105 420 105 458'],
    ['worker-llm', 'M170 482 C270 482 300 482 370 482'],
    ['worker-worktree', 'M520 250 C520 320 220 400 150 470'],
    ['worker-store', 'M170 458 C280 430 300 340 300 250'],
    ['store-advisor', 'M275 250 C275 350 270 400 260 458'],
    ['advisor-store', 'M300 458 C340 420 330 290 330 250'],
    ['advisor-llm', 'M350 482 C360 482 365 482 370 482'],
    ['store-ui', 'M275 188 C275 150 265 140 265 76'],
    ['scheduler-coord', 'M340 295 C500 295 600 200 700 194'],
    ['coord-fleet', 'M820 194 C830 194 830 170 830 160'],
    ['fleet-nfs', 'M880 220 C880 235 880 240 880 250'],
    ['worktree-nfs', 'M610 230 C700 260 780 280 830 280'],
    ['auto-scheduler', 'M360 295 L340 295'],
    ['auto-advisor', 'M405 320 C405 400 350 430 300 458'],
  ];
  const children = [
    ArchZone('zone-host', 20, 160, 610, 250, t('guide.arch.host')),
    ArchZone('zone-agent', 20, 430, 610, 100, t('guide.arch.agents')),
    ArchZone('zone-cluster', 650, 55, 300, 300, t('guide.arch.clusterZone')),
  ];
  for (const link of links) children.push(ArchLink(link[0], link[1], activeLinks.has(link[0])));
  for (const node of nodes) children.push(ArchNode(node[0], node[1], node[2], node[3], node[4], node[5], node[6], activeNodes.has(node[0])));
  for (let index = 0; index < current.motion.length; index += 1) {
    const linkId = current.motion[index];
    const link = links.find((entry) => entry[0] === linkId);
    if (link) children.push(GuideMotionDot('arch-dot-' + index, link[1], '4.2s', (index * 1.1) + 's'));
  }
  return h(
    'svg',
    { className: 'rl-arch-svg', viewBox: '0 0 960 560', role: 'img', 'aria-label': t('guide.arch.title') },
    ...children,
  );
}
function ArchitectureWalkthrough({ t }) {
  const [step, setStep] = React.useState(0);
  const total = ARCH_STEPS.length;
  const current = ARCH_STEPS[step];
  const go = (next) => setStep(Math.max(0, Math.min(total - 1, next)));
  return h(
    'div',
    { className: 'rl-arch-walk' },
    h('div', { className: 'rl-arch-stage' }, h(ArchitectureDiagram, { t, step })),
    h(
      'div',
      { className: 'rl-arch-step-panel' },
      h(
        'div',
        { className: 'rl-arch-step-head' },
        h('span', { className: 'rl-arch-step-index' }, t('guide.arch.step', { current: step + 1, total })),
        h('strong', { className: 'rl-arch-step-title' }, t(current.title)),
        h(
          'div',
          { className: 'rl-arch-step-actions' },
          h(LabButton, { label: t('guide.arch.prev'), variant: 'ghost', disabled: step === 0, onClick: () => go(step - 1) }),
          step < total - 1
            ? h(LabButton, { label: t('guide.arch.next'), variant: 'primary', onClick: () => go(step + 1) })
            : h(LabButton, { label: t('guide.arch.restart'), variant: 'ghost', onClick: () => go(0) }),
        ),
      ),
      h('p', { className: 'rl-arch-step-desc', 'aria-live': 'polite' }, t(current.desc)),
      h(
        'div',
        { className: 'rl-arch-step-dots' },
        ARCH_STEPS.map((entry, index) => h('button', {
          key: entry?.title,
          type: 'button',
          className: 'rl-guide-dot' + (index === step ? ' rl-guide-dot-active' : ''),
          'aria-label': t('guide.arch.step', { current: index + 1, total }),
          'aria-selected': index === step,
          onClick: () => setStep(index),
        })),
      ),
    ),
  );
}

const DEMO_NODES = [
  { id: 'root', x: 50, y: 13, label: 'guide.demo.root' },
  { id: 'c1', x: 25, y: 46, label: 'guide.demo.childA' },
  { id: 'c2', x: 75, y: 46, label: 'guide.demo.childB' },
  { id: 'c3', x: 12, y: 78, label: 'guide.demo.childC' },
  { id: 'c4', x: 37, y: 78, label: 'guide.demo.childD' },
  { id: 'c5', x: 63, y: 78, label: 'guide.demo.childE' },
  { id: 'c6', x: 88, y: 78, label: 'guide.demo.childF' },
];
const DEMO_EDGES = [
  ['root', 'c1'],
  ['root', 'c2'],
  ['c1', 'c3'],
  ['c1', 'c4'],
  ['c2', 'c5'],
  ['c2', 'c6'],
];
const DEMO_STEPS = [
  {
    title: 'guide.demo.step1.title', desc: 'guide.demo.step1.desc',
    statuses: { root: 'planned' }, selected: 'root', auto: false, trace: false,
    logs: [['projectCreated', '10:00'], ['nodePlanned', '10:00']],
  },
  {
    title: 'guide.demo.step2.title', desc: 'guide.demo.step2.desc',
    statuses: { root: 'running' }, selected: 'root', auto: false, trace: false,
    logs: [['nodeStarted', '10:01']],
  },
  {
    title: 'guide.demo.step3.title', desc: 'guide.demo.step3.desc',
    statuses: { root: 'completed' }, selected: 'root', auto: false, trace: false,
    logs: [['nodeCompleted', '10:04']],
  },
  {
    title: 'guide.demo.step4.title', desc: 'guide.demo.step4.desc',
    statuses: { root: 'completed', c1: 'planned', c2: 'planned' }, selected: 'c1', auto: false, trace: false,
    logs: [['advisorProposed', '10:05']],
  },
  {
    title: 'guide.demo.step5.title', desc: 'guide.demo.step5.desc',
    statuses: { root: 'completed', c1: 'running', c2: 'planned' }, selected: 'c1', auto: false, trace: false,
    logs: [['userApproved', '10:06'], ['nodeStarted', '10:06']],
  },
  {
    title: 'guide.demo.step6.title', desc: 'guide.demo.step6.desc',
    statuses: { root: 'completed', c1: 'completed', c2: 'planned' }, selected: 'c1', auto: false, trace: true,
    logs: [['traceOpened', '10:09'], ['nodeCompleted', '10:08']],
  },
  {
    title: 'guide.demo.step7.title', desc: 'guide.demo.step7.desc',
    statuses: { root: 'completed', c1: 'completed', c2: 'running', c3: 'planned', c4: 'planned' }, selected: 'c2', auto: true, trace: false,
    logs: [['autoStarted', '10:10'], ['autoReview', '10:11']],
  },
  {
    title: 'guide.demo.step8.title', desc: 'guide.demo.step8.desc',
    statuses: { root: 'completed', c1: 'completed', c2: 'completed', c3: 'completed', c4: 'running', c5: 'planned' }, selected: 'c4', auto: true, trace: false,
    logs: [['autoReview', '10:14'], ['autoWaiting', '10:15']],
  },
];

function WorkspaceDemo({ t }) {
  const [step, setStep] = React.useState(0);
  const [selected, setSelected] = React.useState(DEMO_STEPS[0].selected);
  const [traceOpen, setTraceOpen] = React.useState(false);
  const total = DEMO_STEPS.length;
  const current = DEMO_STEPS[step];
  React.useEffect(() => {
    setSelected(current.selected);
    setTraceOpen(current.trace === true);
  }, [step]);
  const go = (next) => setStep(Math.max(0, Math.min(total - 1, next)));
  const present = DEMO_NODES.filter((node) => current.statuses[node?.id] !== undefined);
  const selectedNode = present.find((node) => node?.id === selected) || present[0] || DEMO_NODES[0];
  const selectedStatus = current.statuses[selectedNode.id] || 'planned';
  const runningCount = present.filter((node) => current.statuses[node?.id] === 'running').length;
  const nodeById = (id) => DEMO_NODES.find((node) => node?.id === id);
  const statusText = (status) => t('guide.demo.nodeStatus.' + status);
  const inspectorValue = (labelKey, value) => h(
    'div',
    { className: 'rl-demo-info-row' },
    h('span', { className: 'rl-demo-info-key' }, t(labelKey)),
    h('span', { className: 'rl-demo-info-value' }, value),
  );
  const tracePanel = traceOpen
    ? h(
        'div',
        { className: 'rl-demo-trace', role: 'dialog', 'aria-label': t('guide.demo.trace.title') },
        h(
          'div',
          { className: 'rl-demo-trace-head' },
          h('strong', null, t('guide.demo.trace.title')),
          h('button', { type: 'button', className: 'rl-demo-trace-close', onClick: () => setTraceOpen(false) }, '✕'),
        ),
        h('p', { className: 'rl-demo-trace-line' }, t('guide.demo.trace.user')),
        h('p', { className: 'rl-demo-trace-line' }, t('guide.demo.trace.agent')),
        h('p', { className: 'rl-demo-trace-line rl-demo-trace-mono' }, t('guide.demo.trace.tool')),
        h('p', { className: 'rl-demo-trace-line rl-demo-trace-mono' }, t('guide.demo.trace.report')),
      )
    : null;
  return h(
    'div',
    { className: 'rl-demo-walk' },
    h(
      'div',
      { className: 'rl-demo-shell' },
      h(
        'div',
        { className: 'rl-demo-topbar' },
        h('span', { className: 'rl-demo-title' }, t('guide.demo.projectTitle')),
        h('span', { className: 'rl-demo-mock' }, t('guide.demo.mockBadge')),
        h('span', { className: 'rl-demo-mode' + (current.auto ? ' rl-demo-mode-auto' : '') }, current.auto ? t('guide.demo.auto') : t('guide.demo.manual')),
        h('span', { className: 'rl-demo-running' }, '● ' + runningCount),
        h(
          'div',
          { className: 'rl-demo-top-actions' },
          h(LabButton, {
            label: t('guide.demo.start'),
            variant: 'primary',
            disabled: step >= total - 1,
            onClick: () => go(step + 1),
          }),
          h(LabButton, { label: t('guide.demo.trace'), variant: 'ghost', onClick: () => setTraceOpen((value) => !value) }),
          h(LabButton, {
            label: current.auto ? t('guide.demo.manual') : t('guide.demo.auto'),
            variant: 'ghost',
            onClick: () => go(current.auto ? 3 : 6),
          }),
        ),
      ),
      h(
        'div',
        { className: 'rl-demo-main' },
        h(
          'div',
          { className: 'rl-demo-rail' },
          h('span', { className: 'rl-demo-rail-head' }, t('guide.demo.eventsHint')),
          present.map((node) => h(
            'button',
            {
              key: node?.id,
              type: 'button',
              className: 'rl-demo-rail-row' + (node?.id === selectedNode.id ? ' rl-demo-rail-row-active' : ''),
              onClick: () => setSelected(node?.id),
            },
            h('span', { className: 'rl-demo-rail-dot rl-demo-node-' + current.statuses[node?.id] }),
            h('span', null, t(node?.label)),
          )),
        ),
        h(
          'div',
          { className: 'rl-demo-canvas' },
          h(
            'svg',
            { className: 'rl-demo-edges', viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' },
            DEMO_EDGES.filter(([from, to]) => current.statuses[from] !== undefined && current.statuses[to] !== undefined).map(([from, to]) => {
              const a = nodeById(from);
              const b = nodeById(to);
              const d = 'M' + a.x + ' ' + a.y + ' C' + a.x + ' ' + ((a.y + b.y) / 2) + ' ' + b.x + ' ' + ((a.y + b.y) / 2) + ' ' + b.x + ' ' + b.y;
              return h('path', { key: from + '-' + to, d, className: 'rl-demo-edge' });
            }),
          ),
          present.map((node) => h(
            'button',
            {
              key: node?.id,
              type: 'button',
              className: 'rl-demo-node rl-demo-node-' + current.statuses[node?.id] + (node?.id === selectedNode.id ? ' rl-demo-node-selected' : ''),
              style: { left: node?.x + '%', top: node?.y + '%' },
              onClick: () => setSelected(node?.id),
            },
            h('span', { className: 'rl-demo-node-title' }, t(node?.label)),
            h('span', { className: 'rl-demo-node-status' }, statusText(current.statuses[node?.id])),
          )),
          traceOpen ? tracePanel : null,
        ),
        h(
          'div',
          { className: 'rl-demo-inspector' },
          h('span', { className: 'rl-demo-panel-title' }, t('guide.demo.inspector')),
          h('strong', { className: 'rl-demo-inspector-title' }, t(selectedNode.label)),
          inspectorValue('guide.demo.status', statusText(selectedStatus)),
          inspectorValue('guide.demo.branch', 'node/' + selectedNode.id),
          inspectorValue('guide.demo.session', 'session-demo-' + selectedNode.id),
          inspectorValue('guide.demo.report', selectedStatus === 'completed' ? 'val_loss=0.71 · 4f2c1a' : '—'),
        ),
      ),
      h(
        'div',
        { className: 'rl-demo-log' },
        h('span', { className: 'rl-demo-log-head' }, t('guide.demo.events')),
        current.logs.map(([key, time]) => h(
          'span',
          { key, className: 'rl-demo-log-row' },
          h('span', { className: 'rl-demo-log-time' }, time),
          h('span', null, t('guide.demo.log.' + key)),
        )),
      ),
    ),
    h(
      'div',
      { className: 'rl-demo-step-panel' },
      h(
        'div',
        { className: 'rl-demo-step-head' },
        h('span', { className: 'rl-demo-step-index' }, t('guide.demo.step', { current: step + 1, total })),
        h('strong', { className: 'rl-demo-step-title' }, t(current.title)),
        h(
          'div',
          { className: 'rl-demo-step-actions' },
          h(LabButton, { label: t('guide.demo.prev'), variant: 'ghost', disabled: step === 0, onClick: () => go(step - 1) }),
          step < total - 1
            ? h(LabButton, { label: t('guide.demo.next'), variant: 'primary', onClick: () => go(step + 1) })
            : h(LabButton, { label: t('guide.demo.restart'), variant: 'ghost', onClick: () => go(0) }),
        ),
      ),
      h('p', { className: 'rl-demo-step-desc', 'aria-live': 'polite' }, t(current.desc)),
    ),
  );
}

function GuideVisual({ kind, t }) {
  if (kind === 'git') return GuideVisualGit(t);
  if (kind === 'dag') return GuideVisualDag(t);
  if (kind === 'execute') return GuideVisualExecute(t);
  if (kind === 'scheduler') return GuideVisualScheduler(t);
  if (kind === 'cluster') return GuideVisualCluster(t);
  if (kind === 'architecture') return h(ArchitectureWalkthrough, { t });
  if (kind === 'workspaceDemo') return h(WorkspaceDemo, { t });
  if (kind === 'review') return GuideVisualReview(t);
  if (kind === 'loop') return GuideVisualLoop(t);
  return GuideVisualNode(t);
}

/** Full-screen, swipeable, animated onboarding deck. */
function GuideModal({ t, onClose, onStart }) {
  const [index, setIndex] = React.useState(0);
  const touchXRef = React.useRef(null);
  const mouseXRef = React.useRef(null);
  const total = GUIDE_PAGE_KEYS.length;
  const page = GUIDE_PAGE_KEYS[index];
  const go = (next) => setIndex(Math.max(0, Math.min(total - 1, next)));
  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
  const onKeyDown = (event) => {
      if (event?.key === 'Escape') onClose();
      else if (event?.key === 'ArrowRight') setIndex((value) => Math.min(total - 1, value + 1));
      else if (event?.key === 'ArrowLeft') setIndex((value) => Math.max(0, value - 1));
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose, total]);
  const onMouseDown = (event) => {
    if (event?.button === 0) mouseXRef.current = event?.clientX;
  };
  const onMouseUp = (event) => {
    if (mouseXRef.current === null) return;
    const delta = event?.clientX - mouseXRef.current;
    mouseXRef.current = null;
    if (Math.abs(delta) <= 40) return;
    if (delta < 0) go(index + 1);
    else go(index - 1);
  };
  const onTouchStart = (event) => {
    if (event?.touches && event?.touches.length > 0) touchXRef.current = event?.touches[0].clientX;
  };
  const onTouchEnd = (event) => {
    if (touchXRef.current === null || !event?.changedTouches || event?.changedTouches.length === 0) return;
    const delta = event?.changedTouches[0].clientX - touchXRef.current;
    touchXRef.current = null;
    if (delta <= -40) go(index + 1);
    else if (delta >= 40) go(index - 1);
  };
  return h(
    'div',
    { className: 'rl-guide-layer' },
    h('div', { className: 'rl-guide-backdrop', onClick: onClose }),
    h(
      'div',
      { className: 'rl-guide-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('guide.title') },
      h(
        'div',
        { className: 'rl-guide-head' },
        h('span', { className: 'rl-guide-eyebrow' }, t('guide.subtitle')),
        h('span', { className: 'rl-guide-count' }, t('guide.page', { current: index + 1, total })),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('guide.close'), onClick: onClose }),
      ),
      h(
        'div',
        { className: 'rl-guide-body' + (page.visual === 'architecture' ? ' rl-guide-body-arch' : page.visual === 'workspaceDemo' ? ' rl-guide-body-demo' : ''), onTouchStart, onTouchEnd, onMouseDown, onMouseUp },
        h(
          'div',
          { key: 'text-' + index, className: 'rl-guide-text' },

          h(
            'div',
            { className: 'rl-guide-kicker' },
            h('span', { className: 'rl-guide-chip' }, t(page.eyebrow)),
            h('span', { className: 'rl-guide-benefit' }, t(page.benefit)),
          ),
          h('h2', { className: 'rl-guide-page-title' }, t(page.title)),
          h('p', { className: 'rl-guide-lead' }, t(page.lead)),
          h('ul', { className: 'rl-guide-points' }, page.bullets.map((key) => h('li', { key }, t(key)))),
        ),
        h(
          'div',
          { key: 'visual-' + index, className: 'rl-guide-visual' + (page.visual === 'architecture' ? ' rl-guide-visual-arch' : page.visual === 'workspaceDemo' ? ' rl-guide-visual-demo' : '') },
          h(GuideVisual, { kind: page.visual, t }),
        ),
      ),
      h(
        'div',
        { className: 'rl-guide-foot' },
        h(
          'div',
          { className: 'rl-guide-dots', role: 'tablist' },
          GUIDE_PAGE_KEYS.map((entry, dotIndex) => h(
            'button',
            {
              key: entry?.visual,
              type: 'button',
              className: 'rl-guide-dot' + (dotIndex === index ? ' rl-guide-dot-active' : ''),
              'aria-label': t('guide.page', { current: dotIndex + 1, total }),
              'aria-selected': dotIndex === index,
              onClick: () => setIndex(dotIndex),
            },
          )),
        ),
        h('span', { className: 'rl-guide-swipe' }, t('guide.swipe')),
        h('div', { className: 'rl-guide-actions' },
          h(LabButton, { label: t('guide.prev'), variant: 'ghost', disabled: index === 0, onClick: () => go(index - 1) }),
          index < total - 1
            ? h(LabButton, { label: t('guide.next'), variant: 'primary', onClick: () => go(index + 1) })
            : h(LabButton, { label: t('guide.start'), variant: 'primary', onClick: onStart }),
        ),
      ),
    ),
  );
}
// #endregion

// Owned by the page, not a project modal: the result survives navigation
// back to the project list, and never offers a second destructive submission.
