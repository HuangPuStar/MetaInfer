// #region profiler trace viewer (issue #94)
/** Google Perfetto UI owns trace rendering (issue #94 follow-up: standard UI). */
const TRACE_PERFETTO_ORIGIN = 'https://ui.perfetto.dev';
/** Same-origin self-hosted build (served by the Host when installed). */
const TRACE_PERFETTO_LOCAL_SRC = '/metainfer/perfetto/#!/?mode=embedded';
/** Embedded mode disables the sidebar and the file-drop handler. */
const TRACE_PERFETTO_EXTERNAL_SRC = TRACE_PERFETTO_ORIGIN + '/#!/?mode=embedded';
/** Handshake ping cadence; the UI answers PONG once its listener is ready. */
const TRACE_PING_MS = 150;
/** Give the embedded UI this long to answer PONG before offering fallbacks. */
const TRACE_PERFETTO_TIMEOUT_MS = 12000;
/** Project-chat poll cadence while a trace action is in flight. */
const TRACE_CHAT_POLL_MS = 1500;
/** Upper bound on chat polls so a failed turn cannot spin forever. */
const TRACE_CHAT_TRIES = 60;
/** Rows rendered by the kernel selector rail. */
const TRACE_KERNEL_ROWS = 40;
/** Trace actions that materialise a DAG node instead of a chat turn. */
const TRACE_NODE_ACTIONS = Object.freeze(['fusion', 'optimize']);
/** Default and maximum timebox for a trace-created node. */
const TRACE_DEFAULT_TIMEBOX = 30;
const TRACE_MAX_TIMEBOX = 240;
/** Local file ceiling; larger traces must be opened by Host path. */
const TRACE_FILE_LIMIT = 64 * 1024 * 1024;
/** Perfetto zooms this fill ratio when a kernel is picked in the rail. */
const TRACE_VIEW_FILL = 0.9;

/** `1.234 ms` style duration; traces are recorded in microseconds. */
/** Human byte size for a trace file candidate. */
function formatTraceBytes(value) {
  const bytes = numberOr(value, 0);
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

/** Signed percentage for the comparison table; '±0' reads better than '+0'. */
function formatDeltaPct(value) {
  const pct = Number(value);
  if (!Number.isFinite(pct) || pct === 0) return '±0%';
  return (pct > 0 ? '+' : '') + (Math.round(pct * 10) / 10) + '%';
}

function formatTraceMicros(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  if (number >= 1_000_000) return (number / 1_000_000).toFixed(3) + ' s';
  if (number >= 1000) return (number / 1000).toFixed(3) + ' ms';
  return number.toFixed(1) + ' µs';
}

function formatTraceShape(dims) {
  const rows = asArray(dims);
  if (rows.length === 0) return '—';
  const parts = rows.map((entry) => (Array.isArray(entry) ? '[' + entry.join('x') + ']' : String(entry)));
  return '[' + parts.join(', ') + ']';
}

function traceWindowOf(payload) {
  const window = asObject(asObject(payload)?.window);
  const start = Number(window?.startTs);
  const end = Number(window?.endTs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { from: start, to: end };
}

/**
 * Trace workspace: Google Perfetto renders the trace in an embedded iframe
 * (`mode=embedded`), the Host parses the same bytes for the kernel rail, and
 * the nine Agent actions run from the rail. Selecting a kernel in the rail
 * zooms Perfetto to that slice via the documented postMessage API.
 */
function ProfilerTab({ projectId, t, active, nodes = [], request = null }) {
  const tr = typeof t === 'function' ? t : (key) => key;
  const [traces, setTraces] = React.useState([]);
  // Multi-trace comparison: at most three columns stay legible, and the first
  // opened trace is the baseline every delta is measured against.
  const [compareIds, setCompareIds] = React.useState([]);
  const [compare, setCompare] = React.useState(null);
  const [compareBusy, setCompareBusy] = React.useState(false);
  const [candidates, setCandidates] = React.useState({ nodeId: '', rows: [], error: '', busy: false });
  const [candidateNode, setCandidateNode] = React.useState('');
  const [pickedCandidates, setPickedCandidates] = React.useState([]);
  const [traceNodes, setTraceNodes] = React.useState({ rows: [], busy: true, error: '' });
  const [traceId, setTraceId] = React.useState('');
  const [summary, setSummary] = React.useState(null);
  const [phase, setPhase] = React.useState('idle');
  const [error, setError] = React.useState('');
  const [pathInput, setPathInput] = React.useState('');
  const [search, setSearch] = React.useState('');
  const [sort, setSort] = React.useState('sum');
  const [kernels, setKernels] = React.useState({ rows: [], matched: 0, total: 0 });
  const [selected, setSelected] = React.useState(null);
  const [showDetail, setShowDetail] = React.useState(false);
  const [chat, setChat] = React.useState([]);
  const [busy, setBusy] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [actionError, setActionError] = React.useState('');
  const [nodeDialog, setNodeDialog] = React.useState(null);
  const [timebox, setTimebox] = React.useState(TRACE_DEFAULT_TIMEBOX);
  const [question, setQuestion] = React.useState('');
  const [perfetto, setPerfetto] = React.useState({ state: 'starting', loaded: false, origin: 'local' });
  const aliveRef = React.useRef(true);
  const kernelsRef = React.useRef([]);
  const selectKernelRef = React.useRef(null);
  const frameRef = React.useRef(null);
  const pingRef = React.useRef(null);
  const timerRef = React.useRef(null);
  const chatTimerRef = React.useRef(null);
  const kernelsSeqRef = React.useRef(0);
  const selectKernelSeqRef = React.useRef(0);

  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      if (chatTimerRef.current !== null) clearTimeout(chatTimerRef.current);
      if (pingRef.current !== null) clearInterval(pingRef.current);
    };
  }, []);

  const perfettoWindow = React.useCallback(() => {
    const frame = frameRef.current;
    return frame === null || frame === undefined ? null : frame.contentWindow;
  }, []);

  const expectedPerfettoOrigin = React.useCallback((originKind) => {
    if (originKind === 'local') {
      const locOrigin = typeof window !== 'undefined' ? window.location?.origin : '';
      return typeof locOrigin === 'string' && locOrigin !== '' && locOrigin !== 'null' ? locOrigin : '*';
    }
    return TRACE_PERFETTO_ORIGIN;
  }, []);

  const postPerfetto = React.useCallback((payload, transfer) => {
    const target = perfettoWindow();
    if (target === null) return false;
    const targetOrigin = expectedPerfettoOrigin(perfetto.origin);
    try {
      if (Array.isArray(transfer) && transfer.length > 0) target.postMessage(payload, targetOrigin, transfer);
      else target.postMessage(payload, targetOrigin);
      return true;
    } catch (reason) {
      return false;
    }
  }, [perfettoWindow, expectedPerfettoOrigin, perfetto.origin]);

  // PING/PONG: the Perfetto message channel is not buffered, so the trace
  // can only be posted after the UI answers PONG.
  // Latest kernel rows, for the Perfetto selection bridge (the message
  // listener must not be re-bound on every kernel page).
  React.useEffect(() => { kernelsRef.current = asArray(kernels.rows); }, [kernels]);

  React.useEffect(() => {
    if (active === false || typeof window === 'undefined') return undefined;
    const origin = perfetto.origin;
    const allowedOrigin = expectedPerfettoOrigin(origin);
    const onMessage = (event) => {
      const target = perfettoWindow();
      if (target === null || event.source !== target) return;
      if (allowedOrigin !== '*' && typeof event.origin === 'string' && event.origin !== '' && event.origin !== allowedOrigin) return;
      if (event.data === 'PONG') {
        if (pingRef.current !== null) clearInterval(pingRef.current);
        pingRef.current = null;
        setPerfetto((previous) => (previous.state === 'ready' ? previous : { ...previous, state: 'ready' }));
        return;
      }
      // Self-hosted hook: the user picked a slice inside Perfetto.
      const selection = asObject(asObject(event.data).metainfer)?.selection;
      const text = firstString(asObject(selection).text);
      if (text === '') return;
      const needle = text.toLowerCase();
      let match = null;
      for (const row of kernelsRef.current) {
        const name = firstString(asObject(row).name);
        if (name.length < 8) continue;
        if (needle.includes(name.toLowerCase())) { match = row; break; }
      }
      if (match === null) {
        for (const row of kernelsRef.current) {
          const family = firstString(asObject(row).family);
          if (family.length < 8) continue;
          if (needle.includes(family.toLowerCase())) { match = row; break; }
        }
      }
      if (match === null) return;
      const index = numberOr(asObject(match).kernelIndex, -1);
      if (index < 0) return;
      const handler = selectKernelRef.current;
      if (typeof handler !== 'function') return;
      void handler(index, true);
    };
    window.addEventListener('message', onMessage);
    if (pingRef.current !== null) clearInterval(pingRef.current);
    const ping = () => { postPerfetto('PING'); };
    ping();
    pingRef.current = setInterval(ping, TRACE_PING_MS);
    const timeout = setTimeout(() => {
      if (origin === 'local') {
        // Self-hosted assets are not installed: retry against the public UI.
        setPerfetto((previous) => (previous.state === 'ready' ? previous : { state: 'starting', loaded: false, origin: 'external' }));
        return;
      }
      setPerfetto((previous) => (previous.state === 'ready' ? previous : { ...previous, state: 'unavailable', loaded: false }));
    }, TRACE_PERFETTO_TIMEOUT_MS);
    timerRef.current = timeout;
    return () => {
      window.removeEventListener('message', onMessage);
      if (pingRef.current !== null) clearInterval(pingRef.current);
      pingRef.current = null;
      clearTimeout(timeout);
    };
    // selectKernel/selected are read through refs; binding once per origin is
    // what keeps the Perfetto ping loop stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, perfetto.origin, perfettoWindow, postPerfetto]);

  const loadTraces = React.useCallback(async (signal) => {
    try {
      const data = await api.fetchTraces(signal, tr);
      if (signal?.aborted) return;
      setTraces(asArray(asObject(data).traces));
    } catch (reason) {
      if (!isAbortError(reason)) setActionError(describeError(reason, tr));
    }
  }, [tr]);

  React.useEffect(() => {
    if (active === false) return undefined;
    const controller = new AbortController();
    void loadTraces(controller.signal);
    return () => controller.abort();
  }, [active, loadTraces]);

  const refreshTraceSeqRef = React.useRef(0);
  const refreshTrace = React.useCallback(async (id) => {
    if (typeof id !== 'string' || id === '') return;
    const seq = (refreshTraceSeqRef.current += 1);
    setPhase('loading');
    setError('');
    try {
      const data = await api.fetchTrace(id, 'summary', {}, tr);
      if (!aliveRef.current || refreshTraceSeqRef.current !== seq) return;
      setSummary(asObject(data));
      setTraceId(id);
      setSelected(null);
      setShowDetail(false);
      // Do NOT force 'ready' here: Perfetto accepts messages only after its
      // document is complete (PONG), otherwise the trace is silently dropped.
      setPerfetto((previous) => ({ ...previous, loaded: false }));
      setPhase('ready');
    } catch (reason) {
      if (!aliveRef.current || refreshTraceSeqRef.current !== seq) return;
      setPhase('error');
      setError(describeError(reason, tr));
    }
  }, [tr]);

  // Hand the raw bytes to Perfetto once the channel is up and a trace exists.
  React.useEffect(() => {
    if (traceId === '' || perfetto.state !== 'ready') return undefined;
    let cancelled = false;
    (async () => {
      try {
        const buffer = await api.fetchTraceBytes(traceId, tr);
        if (cancelled || !aliveRef.current) return;
        const title = firstString(asObject(summary).name) || traceId;
        const posted = postPerfetto({ perfetto: { buffer, title, keepApiOpen: true } }, [buffer]);
        if (!cancelled) setPerfetto((previous) => ({ ...previous, loaded: posted }));
      } catch (reason) {
        if (cancelled || !aliveRef.current) return;
        setPerfetto((previous) => ({ ...previous, state: 'unavailable', loaded: false }));
        setActionError(describeError(reason, tr));
      }
    })();
    return () => { cancelled = true; };
  }, [traceId, perfetto.state, summary, postPerfetto, tr]);

  const loadKernels = React.useCallback(async (id, sortKey, query) => {
    const seq = kernelsSeqRef.current + 1;
    kernelsSeqRef.current = seq;
    try {
      const data = await api.fetchTrace(id, 'kernels', { sort: sortKey, q: query, limit: 200 }, tr);
      if (!aliveRef.current || kernelsSeqRef.current !== seq) return;
      setKernels({
        rows: asArray(asObject(data).rows),
        matched: numberOr(asObject(data).matched, 0),
        total: numberOr(asObject(data).total, 0),
      });
    } catch (reason) {
      if (kernelsSeqRef.current === seq && !isAbortError(reason)) setActionError(describeError(reason, tr));
    }
  }, [tr]);

  React.useEffect(() => {
    if (phase !== 'ready' || traceId === '') return undefined;
    const delay = search === '' ? 0 : 150;
    if (delay === 0) {
      void loadKernels(traceId, sort, '');
      return undefined;
    }
    const handle = setTimeout(() => { void loadKernels(traceId, sort, search); }, delay);
    return () => clearTimeout(handle);
  }, [phase, search, sort, traceId, loadKernels]);

  const openTrace = async (payload) => {
    setPhase('loading');
    setError('');
    setNotice('');
    try {
      const data = await api.openTrace(payload, tr);
      if (!aliveRef.current) return;
      await refreshTrace(asObject(data).traceId);
      await loadTraces();
    } catch (reason) {
      if (!aliveRef.current) return;
      setPhase('error');
      setError(describeError(reason, tr));
    }
  };

  const openByPath = () => {
    const value = pathInput.trim();
    if (value === '') return;
    void openTrace({ path: value });
  };

  const openByFile = async (event) => {
    const file = event?.target?.files?.[0];
    if (!file) return;
    if (file.size > TRACE_FILE_LIMIT) {
      setActionError(tr('ws.trace.tooLarge'));
      return;
    }
    try {
      const displayName = firstString(file.name) || 'uploaded-trace.json';
      if (displayName.toLowerCase().endsWith('.gz')) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = '';
        const chunk = 0x8000;
        for (let offset = 0; offset < bytes.length; offset += chunk) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
        }
        await openTrace({ encoding: 'gzip-base64', contentBase64: btoa(binary), name: displayName });
      } else {
        const text = await file.text();
        await openTrace({ content: text, name: displayName });
      }
    } catch (reason) {
      setActionError(describeError(reason, tr));
    } finally {
      if (event?.target) event.target.value = '';
    }
  };

  const revealInPerfetto = (detail) => {
    if (perfetto.state !== 'ready') return;
    const kernel = asObject(asObject(detail).kernel);
    const ts = Number(kernel.ts);
    const dur = Number(kernel.dur);
    if (!Number.isFinite(ts)) return;
    // Perfetto's postMessage time range is absolute seconds, while chrome
    // traces from torch.profiler record microseconds.
    postPerfetto({
      perfetto: {
        timeStart: ts / 1e6,
        timeEnd: (ts + Math.max(Number.isFinite(dur) ? dur : 0, 1)) / 1e6,
        viewPercentage: TRACE_VIEW_FILL,
      },
    });
  };

  const selectKernel = async (kernelIndex, openDetail) => {
    if (!Number.isInteger(kernelIndex) || traceId === '') return;
    const seq = selectKernelSeqRef.current + 1;
    selectKernelSeqRef.current = seq;
    setBusy('kernel');
    setActionError('');
    try {
      const data = await api.fetchTrace(traceId, 'kernel', { kernel: kernelIndex }, tr);
      if (!aliveRef.current || selectKernelSeqRef.current !== seq) return;
      const payload = asObject(data);
      setSelected({ index: kernelIndex, detail: asObject(payload.detail), actions: asArray(payload.actions) });
      setShowDetail(openDetail === true);
      revealInPerfetto(payload.detail);
    } catch (reason) {
      if (aliveRef.current && selectKernelSeqRef.current === seq) setActionError(describeError(reason, tr));
    } finally {
      if (aliveRef.current && selectKernelSeqRef.current === seq) setBusy('');
    }
  };

  selectKernelRef.current = selectKernel;

  const pollChat = async (before) => {
    for (let attempt = 0; attempt < TRACE_CHAT_TRIES; attempt += 1) {
      if (!aliveRef.current) return;
      await new Promise((resolve) => {
        if (chatTimerRef.current !== null) clearTimeout(chatTimerRef.current);
        chatTimerRef.current = setTimeout(() => { chatTimerRef.current = null; resolve(); }, TRACE_CHAT_POLL_MS);
      });
      if (!aliveRef.current) return;
      try {
        const data = await api.fetchChat(projectId, undefined, tr);
        if (!aliveRef.current) return;
        const messages = asArray(asObject(data).messages);
        setChat(messages);
        const answered = messages.length > before && messages.some((message, index) => index >= before && asObject(message).role !== 'user');
        if (answered) {
          setNotice('');
          return;
        }
      } catch (reason) {
        if (!aliveRef.current) return;
        if (!isAbortError(reason)) {
          setActionError(describeError(reason, tr));
          return;
        }
      }
    }
    if (aliveRef.current) setNotice('');
  };

  const dispatchAction = async (actionId) => {
    if (selected === null || traceId === '') return;
    setBusy(actionId);
    setActionError('');
    setNotice(tr('ws.trace.dispatching'));
    try {
      const promptData = await api.fetchTrace(traceId, 'prompt', {
        action: actionId,
        kernel: selected.index,
        question,
      }, tr);
      if (!aliveRef.current) return;
      const command = await api.command({ type: 'project.chat', projectId, text: asObject(promptData).prompt }, undefined, tr);
      if (!aliveRef.current) return;
      const messages = asArray(asObject(command).messages);
      if (messages.length > 0) setChat(messages);
      setQuestion('');
      let lastUserIdx = -1;
      for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
        if (asObject(messages[idx]).role === 'user') { lastUserIdx = idx; break; }
      }
      const alreadyAnswered = lastUserIdx >= 0
        && messages.slice(lastUserIdx + 1).some((entry) => asObject(entry).role !== 'user');
      if (alreadyAnswered) {
        setNotice('');
      } else {
        const before = messages.length > 0 ? messages.length : asArray(chat).length;
        await pollChat(before);
      }
    } catch (reason) {
      if (aliveRef.current) {
        setNotice('');
        setActionError(describeError(reason, tr));
      }
    } finally {
      if (aliveRef.current) setBusy('');
    }
  };

  const askQuestion = () => {
    if (question.trim() === '') return;
    void dispatchAction('ask');
  };

  const createNode = async (actionId) => {
    setBusy(actionId);
    setActionError('');
    try {
      const data = await api.command({
        type: 'trace.task',
        projectId,
        traceId,
        kernelIndex: selected?.index,
        action: actionId,
        timeboxMinutes: timebox,
      }, undefined, tr);
      if (!aliveRef.current) return;
      const node = asObject(asObject(data).node);
      setNodeDialog(null);
      setNotice(tr('ws.trace.nodeCreated', { id: firstString(node.id) }));
    } catch (reason) {
      if (aliveRef.current) setActionError(describeError(reason, tr));
    } finally {
      if (aliveRef.current) setBusy('');
    }
  };

  const closeTrace = async () => {
    if (traceId === '') return;
    refreshTraceSeqRef.current += 1;
    try {
      await api.command({ type: 'trace.close', traceId }, undefined, tr);
    } catch (reason) {
      if (aliveRef.current) setActionError(describeError(reason, tr));
    }
    if (!aliveRef.current) return;
    setSummary(null);
    setSelected(null);
    setShowDetail(false);
    setTraceId('');
    setPhase('idle');
    setChat([]);
    setPerfetto((previous) => ({ ...previous, loaded: false }));
    void loadTraces();
  };

  const openPerfettoTab = () => {
    if (typeof window === 'undefined' || typeof window.open !== 'function') return;
    window.open(perfetto.origin === 'local' ? TRACE_PERFETTO_LOCAL_SRC : TRACE_PERFETTO_EXTERNAL_SRC, '_blank', 'noopener');
  };

  const downloadTrace = () => {
    if (traceId === '' || typeof window === 'undefined') return;
    window.open(api.traceBytesUrl(traceId), '_blank', 'noopener');
  };

  // --- DAG node -> trace hop, and multi-trace comparison -----------------
  const candidatesSeqRef = React.useRef(0);
  const loadCandidates = React.useCallback(async (nodeId, signal) => {
    const wanted = firstString(nodeId);
    if (wanted === '') return;
    const seq = (candidatesSeqRef.current += 1);
    setCandidates({ nodeId: wanted, rows: [], error: '', busy: true });
    try {
      const data = await api.fetchTraceCandidates(projectId, wanted, tr, signal);
      if (signal?.aborted === true || !aliveRef.current || candidatesSeqRef.current !== seq) return;
      setCandidates({ nodeId: wanted, rows: asArray(asObject(data).candidates), error: '', busy: false });
    } catch (reason) {
      if (signal?.aborted === true || !aliveRef.current || candidatesSeqRef.current !== seq || isAbortError(reason)) return;
      setCandidates({ nodeId: wanted, rows: [], error: describeError(reason, tr), busy: false });
    }
  }, [projectId, tr]);

  const compareSeqRef = React.useRef(0);
  const loadCompare = React.useCallback(async (ids) => {
    const list = asArray(ids).map((value) => firstString(value)).filter((value) => value !== '');
    const seq = (compareSeqRef.current += 1);
    if (list.length < 2) {
      setCompare(null);
      setCompareBusy(false);
      return;
    }
    setCompareBusy(true);
    try {
      const data = await api.fetchTraceCompare(list, tr);
      if (!aliveRef.current || compareSeqRef.current !== seq) return;
      setCompare(asObject(data));
    } catch (reason) {
      if (!aliveRef.current || compareSeqRef.current !== seq) return;
      setCompare(null);
      setActionError(describeError(reason, tr));
    } finally {
      if (aliveRef.current && compareSeqRef.current === seq) setCompareBusy(false);
    }
  }, [tr]);

  /** Open every selected node trace; two or more land in the compare table. */
  const openNodeTraces = React.useCallback(async (nodeId, relPaths) => {
    const paths = asArray(relPaths).map((value) => firstString(value)).filter((value) => value !== '');
    if (paths.length === 0) return;
    setPhase('loading');
    setError('');
    const openedIds = [];
    try {
      for (const relPath of paths) {
        const data = await api.openTrace({ projectId, nodeId, relPath }, tr);
        const id = firstString(asObject(data).traceId);
        if (id !== '') openedIds.push(id);
      }
    } catch (reason) {
      if (!aliveRef.current) return;
      setPhase('error');
      setError(describeError(reason, tr));
      return;
    }
    if (!aliveRef.current) return;
    await loadTraces();
    if (openedIds.length > 0) await refreshTrace(openedIds[openedIds.length - 1]);
    setCompareIds(openedIds);
    if (openedIds.length > 1) await loadCompare(openedIds);
    else setCompare(null);
  }, [projectId, tr, loadTraces, refreshTrace, loadCompare]);

  // The Workspace bridge forwards "open these node traces" from the inspector.
  React.useEffect(() => {
    if (!request || typeof request !== 'object') return;
    const nodeId = firstString(request.nodeId);
    if (nodeId === '') return;
    setCandidateNode(nodeId);
    if (asArray(request.relPaths).length > 0) void openNodeTraces(nodeId, request.relPaths);
    // request.at makes a repeated selection of the same node files re-open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.at]);

  // Only nodes with at least one trace are offered: probing 900 worktrees one
  // by one from the browser is not an option, so the Host scans once and
  // caches the answer.
  const loadTraceNodes = React.useCallback(async (refresh, signal) => {
    setTraceNodes((previous) => ({ ...previous, busy: true, error: '' }));
    try {
      const data = await api.fetchTraceNodes(projectId, tr, refresh === true, signal);
      if (signal?.aborted === true || !aliveRef.current) return;
      setTraceNodes({ rows: asArray(asObject(data).nodes), busy: false, error: '' });
    } catch (reason) {
      if (signal?.aborted === true || !aliveRef.current || isAbortError(reason)) return;
      setTraceNodes({ rows: [], busy: false, error: describeError(reason, tr) });
    }
  }, [projectId, tr]);

  React.useEffect(() => {
    if (active === false) return undefined;
    const controller = new AbortController();
    void loadTraceNodes(false, controller.signal);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, active]);

  React.useEffect(() => {
    if (candidateNode === '') return undefined;
    const controller = new AbortController();
    void loadCandidates(candidateNode, controller.signal);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidateNode, request?.at]);

  const toggleCandidate = (relPath) => {
    setPickedCandidates((previous) => (previous.indexOf(relPath) >= 0
      ? previous.filter((value) => value !== relPath)
      : [...previous, relPath]));
  };

  const nodeTracePicker = h('div', { className: 'rl-trace-picker', 'data-testid': 'trace-node-picker' },
    h('div', { className: 'rl-trace-picker-head' },
      h('span', { className: 'rl-section-title' }, tr('ws.trace.nodePicker')),
      h('select', {
        className: 'rl-select rl-trace-node-select',
        value: candidateNode,
        'aria-label': tr('ws.trace.nodePicker'),
        onChange: (event) => { setCandidateNode(firstString(event?.target?.value)); setPickedCandidates([]); },
      },
      h('option', { value: '' }, traceNodes.rows.length === 0 ? tr('ws.trace.nodeNone') : tr('ws.trace.nodePickerEmpty')),
      traceNodes.rows.map((row) => {
        const id = firstString(asObject(row).nodeId);
        const title = firstString(asObject(row).title) || id;
        return h('option', { key: 'node-' + id, value: id }, id + ' · ' + title.slice(0, 60));
      })),
      h(LabButton, {
        label: tr('ws.trace.nodeRefresh'),
        variant: 'ghost',
        onClick: () => { void loadTraceNodes(true); },
        title: tr('ws.trace.nodeRefreshHint'),
      }),
      h('span', { className: 'rl-hint' }, tr('ws.trace.nodeHint'))),
    candidates.error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, candidates.error) : null,
    candidates.busy === true ? h(LabLoading, { label: tr('ws.trace.nodeScanning') }) : null,
    candidates.busy !== true && candidateNode !== '' && candidates.rows.length === 0 && candidates.error === ''
      ? h('p', { className: 'rl-hint' }, tr('ws.trace.nodeEmpty'))
      : null,
    candidates.rows.length === 0 ? null : h('div', { className: 'rl-trace-candidates' },
      candidates.rows.map((row) => {
        const entry = asObject(row);
        const relPath = firstString(entry.relPath);
        const picked = pickedCandidates.indexOf(relPath) >= 0;
        return h('label', { key: 'cand-' + relPath, className: 'rl-trace-candidate' + (picked ? ' rl-trace-candidate-on' : '') },
          h('input', {
            type: 'checkbox',
            checked: picked,
            onChange: () => toggleCandidate(relPath),
            'aria-label': relPath,
          }),
          h('span', { className: 'rl-trace-candidate-name' }, relPath),
          h('span', { className: 'rl-trace-kmeta' }, formatTraceBytes(numberOr(entry.size, 0))));
      }),
      h('div', { className: 'rl-trace-candidate-actions' },
        h(LabButton, {
          label: tr('ws.trace.nodeOpen'),
          onClick: () => { void openNodeTraces(candidateNode, pickedCandidates.length > 0 ? pickedCandidates : [firstString(asObject(candidates.rows[0]).relPath)]); },
          disabled: candidateNode === '' || candidates.rows.length === 0,
        }),
        h(LabButton, {
          label: tr('ws.trace.nodeCompare'),
          variant: 'primary',
          onClick: () => { void openNodeTraces(candidateNode, pickedCandidates); },
          disabled: pickedCandidates.length < 2,
        }))));

  const comparePanel = compare === null ? null : (() => {
    const columns = asArray(compare.columns).map((column) => asObject(column));
    const totals = asArray(compare.totals).map((total) => asObject(total));
    const rows = asArray(compare.rows).map((row) => asObject(row));
    return h('div', { className: 'rl-trace-compare', 'data-testid': 'trace-compare' },
      h('div', { className: 'rl-trace-compare-head' },
        h('span', { className: 'rl-section-title' }, tr('ws.trace.compareTitle')),
        compareBusy ? h(LabLoading, { label: tr('ws.trace.compareBusy') }) : null,
        h(LabButton, { label: tr('ws.trace.compareClose'), variant: 'ghost', onClick: () => { setCompare(null); setCompareIds([]); } })),
      h('div', { className: 'rl-trace-compare-totals' },
        h('span', { className: 'rl-hint' }, tr('ws.trace.compareTotal')),
        totals.map((total, index) => h('span', { key: 'total-' + index, className: 'rl-trace-chip' },
          firstString(total.name) + (index === 0 ? ` (${tr('ws.trace.compareBaseline')})` : '') + ' · ' + formatTraceMicros(numberOr(total.totalKernelUs, 0))
          + (index === 0 ? '' : ' · ' + (total.deltaPct === null || total.deltaPct === undefined ? '—' : formatDeltaPct(numberOr(total.deltaPct, 0))))))),
      h('div', { className: 'rl-trace-compare-table-wrap' },
        h('table', { className: 'rl-trace-compare-table' },
          h('thead', null,
            h('tr', null,
              h('th', null, tr('ws.trace.compareKernel')),
              columns.map((column, index) => h('th', { key: 'col-' + index }, firstString(column.name) || firstString(column.traceId))),
              columns.slice(1).map((column, index) => h('th', { key: 'delta-head-' + index },
                columns.length === 2 ? tr('ws.trace.compareDelta') : `${tr('ws.trace.compareDelta')} ${firstString(column.name) || firstString(column.traceId)}`)))),
          h('tbody', null,
            rows.map((row, rowIndex) => {
              const cells = asArray(row.perTrace);
              const deltas = asArray(row.deltaPct);
              return h('tr', { key: 'row-' + rowIndex },
                h('td', { className: 'rl-trace-compare-name', title: firstString(row.name) }, firstString(row.name)),
                cells.map((cell, index) => h('td', {
                  key: 'cell-' + index,
                  className: index === numberOr(row.fastest, -1) ? 'rl-trace-compare-fast' : '',
                }, formatTraceMicros(numberOr(asObject(cell).sumUs, 0)))),
                columns.slice(1).map((_, deltaIndex) => {
                  const rawDelta = deltas[deltaIndex + 1];
                  return h('td', { key: 'delta-' + deltaIndex },
                    rawDelta === null || rawDelta === undefined ? '—' : formatDeltaPct(numberOr(rawDelta, 0)));
                }));
            })))), 
      compare.truncated === true ? h('p', { className: 'rl-hint' }, tr('ws.trace.compareTruncated', { count: numberOr(compare.rowCount, 0) })) : null);
  })();

  const controls = h('div', { className: 'rl-trace-openbar' },
    h(LabButton, { label: tr('ws.trace.chooseFile'), variant: 'primary', onClick: () => {
      if (typeof document === 'undefined') return;
      const input = document.getElementById('metainfer-trace-file');
      if (input) input.click();
    } }),
    h('input', {
      id: 'metainfer-trace-file',
      type: 'file',
      accept: '.json,.gz,application/json',
      className: 'rl-trace-file',
      onChange: (event) => { void openByFile(event); },
    }),
    h('span', { className: 'rl-trace-sep' }, '·'),
    h(LabInput, {
      value: pathInput,
      placeholder: tr('ws.trace.pathPlaceholder'),
      ariaLabel: tr('ws.trace.pathPlaceholder'),
      onChange: (event) => setPathInput(firstString(event?.target?.value)),
    }),
    h(LabButton, { label: tr('ws.trace.open'), onClick: openByPath, disabled: pathInput.trim() === '' }),
    traceId !== '' ? h(LabButton, { label: tr('ws.trace.close'), variant: 'ghost', onClick: () => { void closeTrace(); } }) : null,
  );

  const uniqueTraces = [];
  const seenTraceKeys = new Set();
  for (const row of traces) {
    const key = firstString(asObject(row).sourcePath) || firstString(asObject(row).traceId);
    if (seenTraceKeys.has(key)) continue;
    seenTraceKeys.add(key);
    uniqueTraces.push(row);
  }
  const recentTraces = uniqueTraces.length === 0
    ? null
    : h('div', { className: 'rl-trace-recent' },
        h('span', { className: 'rl-hint' }, tr('ws.trace.recent')),
        uniqueTraces.map((row) => h('button', {
          key: 'recent-' + firstString(asObject(row).traceId),
          type: 'button',
          className: 'rl-chip rl-trace-recent-item' + (firstString(asObject(row).traceId) === traceId ? ' rl-trace-recent-active' : ''),
          onClick: () => { void refreshTrace(firstString(asObject(row).traceId)); },
        }, firstString(asObject(row).name) || firstString(asObject(row).traceId))));

  const summaryLine = summary === null
    ? null
    : h('div', { className: 'rl-trace-summary' },
        h('strong', null, firstString(summary.name)),
        h('span', null, tr('ws.trace.summary', {
          kernels: numberOr(asObject(summary.counts).kernels, 0),
          ops: numberOr(asObject(summary.counts).ops, 0),
          duration: formatTraceMicros(numberOr(asObject(summary.window).durationUs, 0)),
        })));

  const perfettoStatus = perfetto.state === 'ready'
    ? (perfetto.loaded ? tr('ws.trace.perfetto.loaded') : tr('ws.trace.perfetto.ready'))
    : perfetto.state === 'unavailable'
      ? tr('ws.trace.perfetto.unavailable')
      : perfetto.origin === 'external'
        ? tr('ws.trace.perfetto.external')
        : tr('ws.trace.perfetto.starting');

  const stage = h('div', { className: 'rl-trace-stage' },
    h('div', { className: 'rl-trace-stagebar' },
      h('span', { className: 'rl-trace-chip' }, 'Perfetto UI'),
      h('span', { className: 'rl-hint' }, perfettoStatus),
      h('span', { className: 'rl-trace-stagebar-actions' },
        h(LabButton, { label: tr('ws.trace.perfetto.openTab'), variant: 'ghost', onClick: openPerfettoTab }),
        traceId !== '' ? h(LabButton, { label: tr('ws.trace.perfetto.download'), variant: 'ghost', onClick: downloadTrace }) : null)),
    h('div', { className: 'rl-trace-frame-wrap' },
      h('iframe', {
        key: 'perfetto-' + perfetto.origin,
        ref: frameRef,
        className: 'rl-trace-frame',
        title: 'Perfetto',
        src: perfetto.origin === 'local' ? TRACE_PERFETTO_LOCAL_SRC : TRACE_PERFETTO_EXTERNAL_SRC,
        allow: 'clipboard-write',
      }),
      perfetto.state === 'unavailable'
        ? h('div', { className: 'rl-trace-frame-fallback' },
            h('p', { className: 'rl-hint' }, tr('ws.trace.perfetto.offlineHint')),
            h(LabButton, { label: tr('ws.trace.perfetto.openTab'), variant: 'primary', onClick: openPerfettoTab }))
        : null));

  const kernelRow = asObject(asObject(selected?.detail).kernel);
  const aggregate = asObject(asObject(selected?.detail).aggregate);
  const neighbours = asObject(asObject(selected?.detail).neighbours);
  const actionList = selected !== null && asArray(selected.actions).length > 0
    ? asArray(selected.actions)
    : TRACE_NODE_ACTIONS.concat(['explain']).map((id) => ({ id, kind: TRACE_NODE_ACTIONS.indexOf(id) >= 0 ? 'node' : 'chat' }));

  const kernelList = h('div', { className: 'rl-trace-rail-head' },
    h('span', { className: 'rl-section-title' }, tr('ws.trace.kernels')),
    h(LabInput, {
      value: search,
      placeholder: tr('ws.trace.search'),
      ariaLabel: tr('ws.trace.search'),
      onChange: (event) => setSearch(firstString(event?.target?.value)),
    }),
    h(LabSelect, {
      value: sort,
      ariaLabel: tr('ws.trace.sort'),
      options: [
        { value: 'sum', label: tr('ws.trace.sort.sum') },
        { value: 'count', label: tr('ws.trace.sort.count') },
        { value: 'avg', label: tr('ws.trace.sort.avg') },
        { value: 'max', label: tr('ws.trace.sort.max') },
      ],
      onChange: (event) => setSort(firstString(event?.target?.value, 'sum')),
    }));

  const kernelRows = asArray(kernels.rows).slice(0, TRACE_KERNEL_ROWS).map((row, index) => {
    const id = firstString(asObject(row).name) + ':' + String(index);
    return h('button', {
      key: id,
      type: 'button',
      className: 'rl-trace-krow' + (selected !== null && asObject(row).kernelIndex === selected.index ? ' rl-trace-krow-active' : ''),
      title: firstString(asObject(row).name),
      onClick: () => { void selectKernel(numberOr(asObject(row).kernelIndex, 0), true); },
    },
      h('span', { className: 'rl-trace-kname' }, firstString(asObject(row).shortName)),
      h('span', { className: 'rl-trace-kmeta' },
        '×' + String(numberOr(asObject(row).count, 0)) + ' · ' + formatTraceMicros(numberOr(asObject(row).sumUs, 0))));
  });

  const kernelListPanel = h('div', { className: 'rl-trace-rail', 'data-testid': 'trace-kernel-table' },
    kernelList,
    asArray(kernels.rows).length === 0
      ? h('p', { className: 'rl-hint' }, tr('ws.trace.laneEmpty'))
      : h('div', { className: 'rl-trace-klist' }, kernelRows));

  const detailPanel = h('aside', { className: 'rl-inspector rl-trace-detail', 'data-testid': 'trace-detail' },
    h('div', { className: 'rl-inspector-head' },
      h('button', { type: 'button', className: 'rl-btn rl-btn-ghost', onClick: () => setShowDetail(false) }, '← ' + tr('ws.trace.kernels')),
      selected !== null ? h('span', { className: 'rl-inspector-id rl-mono' }, '#' + String(selected.index)) : null),
    selected === null
      ? h('p', { className: 'rl-hint' }, tr('ws.trace.detailHint'))
      : h('div', null,
          h('div', { className: 'rl-section' },
            h('span', { className: 'rl-section-title', title: firstString(kernelRow.name) }, firstString(kernelRow.shortName)),
            h(LabInfoRow, { label: tr('ws.trace.device'), value: tr('ws.trace.deviceStream', { device: numberOr(kernelRow.device, 0), stream: numberOr(kernelRow.stream, 0) }) }),
            h(LabInfoRow, { label: tr('ws.trace.launchDur'), value: formatTraceMicros(kernelRow.dur) }),
            h(LabInfoRow, { label: tr('ws.trace.aggregate'), value: tr('ws.trace.sort.count') + ' ' + String(numberOr(aggregate.count, 0)) + ' · ' + tr('ws.trace.sort.sum') + ' ' + formatTraceMicros(aggregate.sumUs) + ' · p99 ' + formatTraceMicros(aggregate.p99Us) }),
            h(LabInfoRow, { label: tr('ws.trace.layout'), value: (Array.isArray(kernelRow.grid) ? 'grid [' + kernelRow.grid.join('x') + '] ' : '') + (Array.isArray(kernelRow.block) ? 'block [' + kernelRow.block.join('x') + ']' : '') || '—' }),
            h(LabInfoRow, { label: tr('ws.trace.launch'), value: firstString(asObject(selected.detail).launchOp?.name || asObject(kernelRow.launchOp).name, '—') }),
            h(LabInfoRow, { label: tr('ws.trace.inputs'), value: formatTraceShape(asObject(selected.detail).inputs?.dims) }),
            h(LabInfoRow, { label: tr('ws.trace.dtypes'), value: asArray(asObject(selected.detail).dtypes).length > 0 ? asArray(asObject(selected.detail).dtypes).join(', ') : '—' })),
          asArray(asObject(selected.detail).stack).length > 0
            ? h('div', { className: 'rl-section' },
                h('span', { className: 'rl-section-title' }, tr('ws.trace.stack')),
                h('ol', { className: 'rl-trace-stack' }, asArray(asObject(selected.detail).stack).slice(-10).reverse().map((entry, index) => h('li', { key: 'stack-' + String(index), className: 'rl-mono' },
                  firstString(asObject(entry).name) + (firstString(asObject(entry).source) === '' ? '' : ' @ ' + firstString(asObject(entry).source))))))
            : null,
          h('div', { className: 'rl-trace-neighbours' },
            h('span', { className: 'rl-info-label' }, tr('ws.trace.neighbours') + ' ←'),
            asArray(neighbours.prev).length === 0
              ? h('span', { className: 'rl-hint' }, '—')
              : asArray(neighbours.prev).map((row, index) => h('span', { key: 'prev-' + String(index), className: 'rl-trace-chip' }, firstString(asObject(row).shortName) + ' · ' + formatTraceMicros(numberOr(asObject(row).dur, 0))))),
          h('div', { className: 'rl-trace-neighbours' },
            h('span', { className: 'rl-info-label' }, tr('ws.trace.neighbours') + ' →'),
            asArray(neighbours.next).length === 0
              ? h('span', { className: 'rl-hint' }, '—')
              : asArray(neighbours.next).map((row, index) => h('span', { key: 'next-' + String(index), className: 'rl-trace-chip' }, firstString(asObject(row).shortName) + ' · ' + formatTraceMicros(numberOr(asObject(row).dur, 0))))),
          h('div', { className: 'rl-section' },
            h('span', { className: 'rl-section-title' }, tr('ws.trace.actions')),
            h('p', { className: 'rl-hint' }, tr('ws.trace.actionsHint')),
            h('div', { className: 'rl-inspector-actions rl-trace-actions' },
              actionList.map((action) => {
                const id = firstString(asObject(action).id);
                const isNode = firstString(asObject(action).kind) === 'node';
                return h('button', {
                  key: id,
                  type: 'button',
                  className: 'rl-btn' + (isNode ? ' rl-btn-primary' : ''),
                  disabled: busy !== '',
                  onClick: () => {
                    if (isNode) { setNodeDialog({ action: id }); return; }
                    if (id === 'ask' && question.trim() === '') {
                      const input = typeof document !== 'undefined' ? document.querySelector('.rl-trace-ask input') : null;
                      if (input && typeof input.focus === 'function') input.focus();
                      return;
                    }
                    void dispatchAction(id);
                  },
                }, tr('ws.trace.action.' + id));
              })),
            h('div', { className: 'rl-trace-ask' },
              h(LabInput, {
                value: question,
                placeholder: tr('ws.trace.askPlaceholder'),
                ariaLabel: tr('ws.trace.askPlaceholder'),
                onChange: (event) => setQuestion(firstString(event?.target?.value)),
              }),
              h(LabButton, { label: tr('ws.trace.ask'), disabled: busy !== '' || question.trim() === '', onClick: askQuestion })),
            busy !== '' ? h(LabLoading, { label: tr('ws.trace.dispatching') }) : null,
            notice !== '' ? h('p', { className: 'rl-hint' }, notice) : null,
            actionError !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, actionError) : null),
          h('div', { className: 'rl-trace-chat' },
            h('span', { className: 'rl-section-title' }, tr('ws.trace.chat')),
            asArray(chat).length === 0
              ? h('p', { className: 'rl-hint' }, tr('ws.trace.chatEmpty'))
              : asArray(chat).slice(-6).map((message, index) => {
                  const row = asObject(message);
                  const role = firstString(row.role);
                  return h('div', { key: 'chat-' + String(index), className: 'rl-trace-chat-row rl-trace-chat-' + role },
                    h('span', { className: 'rl-trace-chat-role' }, role === 'user' ? '🙋' : role === 'error' ? '⚠️' : '🤖'),
                    h('span', { className: 'rl-trace-chat-text' }, firstString(row.text)));
                }))));

  const nodeModal = nodeDialog === null ? null : h('div', { className: 'rl-overlay-layer' },
    h('div', { className: 'rl-modal rl-modal-narrow', role: 'dialog', 'aria-modal': 'true' },
      h('div', { className: 'rl-modal-head' }, h('h3', { className: 'rl-modal-title' }, tr('ws.trace.nodeTitle'))),
      h('div', { className: 'rl-modal-body' },
        h('p', { className: 'rl-hint' }, tr('ws.trace.nodeHint')),
        h(LabField, { label: tr('ws.trace.timebox') },
          h(LabInput, { type: 'number', min: 1, max: TRACE_MAX_TIMEBOX, value: String(timebox), onChange: (event) => setTimebox(numberOr(event?.target?.value, TRACE_DEFAULT_TIMEBOX)) }))),
      h('div', { className: 'rl-modal-foot' },
        h(LabButton, { label: tr('common.cancel'), variant: 'ghost', onClick: () => setNodeDialog(null) }),
        h(LabButton, { label: tr('ws.trace.nodeCreate'), variant: 'primary', disabled: busy !== '', onClick: () => { void createNode(firstString(nodeDialog.action)); } }))));

  return h('section', { className: 'rl-trace-page', 'data-testid': 'trace-view' },
    h('header', { className: 'rl-trace-head' },
      h('div', null,
        h('h2', { className: 'rl-page-title' }, tr('ws.trace.title')),
        h('p', { className: 'rl-hint' }, tr('ws.trace.subtitle'))),
      h(LabButton, { label: tr('ws.trace.refresh'), variant: 'ghost', onClick: () => { if (traceId !== '') void refreshTrace(traceId); else void loadTraces(); } })),
    controls,
    nodeTracePicker,
    recentTraces,
    comparePanel,
    error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, error) : null,
    phase === 'loading' ? h(LabLoading, { label: tr('ws.trace.loading') }) : null,
    phase === 'idle' && traces.length === 0 ? h('p', { className: 'rl-hint' }, tr('ws.trace.empty')) : null,
    summaryLine,
    h('div', { className: 'rl-trace-grid' }, stage, showDetail ? detailPanel : kernelListPanel),
    nodeModal);
}
// #endregion profiler trace viewer
