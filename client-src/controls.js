// #region primitives
/** Component-owned stylesheet; unmounting the panel removes it again. */
function LabStyle() {
  return h('style', { key: 'metainfer-research-lab-styles' }, STYLE_TEXT.concat(STYLE_TEXT_OURS));
}

/** Small shared button. */
function LabButton({ label, onClick, variant, disabled, title, ariaLabel, className, testId }) {
  let classes = 'rl-btn';
  if (variant === 'primary') classes += ' rl-btn-primary';
  else if (variant === 'ghost') classes += ' rl-btn-ghost';
  if (typeof className === 'string' && className !== '') classes += ' ' + className;
  return h(
    'button',
    {
      type: 'button',
      className: classes,
      disabled: disabled === true,
      title: typeof title === 'string' ? title : undefined,
      'aria-label': typeof ariaLabel === 'string' ? ariaLabel : undefined,
      'data-testid': typeof testId === 'string' && testId !== '' ? testId : undefined,
      onClick: typeof onClick === 'function' ? onClick : undefined,
    },
    label,
  );
}

/** Download the file currently shown by DSH's official document preview. */
function DocumentDownloadAction({ absolutePath, t }) {
  const target = firstString(absolutePath);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [managed, setManaged] = React.useState(false);
  React.useEffect(() => {
    if (target === '') { setManaged(false); return undefined; }
    let cancelled = false;
    setManaged(false);
    fetch(ROUTES.filesInfo + '?path=' + encodeURIComponent(target))
      .then((response) => response?.json().catch(error => { reportClientFault('document.probeDecode', error); return null; }))
      .then((payload) => {
        if (!cancelled) setManaged(Boolean(payload && payload?.ok === true && payload?.data && payload?.data.managed === true));
      })
      .catch(error => { reportClientFault('document.probe', error); if (!cancelled) setManaged(false); });
    return () => { cancelled = true; };
  }, [target]);
  if (target === '' || !managed) return null;
  const name = target?.split(/[\\/]/).filter(Boolean).pop() || 'download';
  const download = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(ROUTES.filesDownload + '?path=' + encodeURIComponent(target));
      const contentType = response?.headers.get('content-type') || '';
      const disposition = (response?.headers.get('content-disposition') || '').toLowerCase();
      if (contentType.indexOf('application/json') >= 0 && (!response?.ok || !disposition.startsWith('attachment'))) {
        let payload = null;
        try { payload = await response?.json(); } catch (error) { reportClientFault('document.downloadDecode', error); payload = null; }
        throw new LabRequestError(firstString(payload?.error?.code, 'bad_request'), firstString(payload?.error?.message, t('ws.files.downloadError')), response?.status);
      }
      if (!response?.ok) throw new LabRequestError('bad_request', t('ws.files.downloadError'), response?.status);
      const blob = await response?.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (reason) {
      setError(describeError(reason, t));
    } finally {
      setBusy(false);
    }
  };
  return h(
    'button',
    {
      type: 'button',
      className: 'rl-btn rl-btn-ghost rl-btn-sm rl-file-download',
      disabled: busy,
      title: error || t('ws.files.downloadHint'),
      'aria-label': busy ? t('ws.files.downloading') : t('ws.files.download'),
      onClick: download,
    },
    busy ? t('ws.files.downloading') : '⭳ ' + t('ws.files.download'),
  );
}

/** Single-line controlled input. */
function LabInput({ value, placeholder, type, disabled, ariaLabel, onChange, min, max, step, list, id }) {
  return h('input', {
    className: 'rl-input',
    type: type === 'number' ? 'number' : type === 'password' ? 'password' : 'text',
    value: value,
    placeholder: placeholder,
    disabled: disabled === true,
    'aria-label': ariaLabel,
    min: min === undefined ? undefined : String(min),
    max: max === undefined ? undefined : String(max),
    step: step === undefined ? undefined : String(step),
    list: typeof list === 'string' ? list : undefined,
    id: typeof id === 'string' ? id : undefined,
    spellCheck: false,
    onChange: onChange,
  });
}

/** Multi-line controlled input. */
function LabTextarea({ value, placeholder, disabled, ariaLabel, rows, onChange, onKeyDown }) {
  return h('textarea', {
    className: 'rl-textarea',
    value: value,
    placeholder: placeholder,
    disabled: disabled === true,
    'aria-label': ariaLabel,
    rows: typeof rows === 'number' ? rows : 4,
    spellCheck: false,
    onChange: onChange,
    onKeyDown: typeof onKeyDown === 'function' ? onKeyDown : undefined,
  });
}

/** Controlled native select. */
function LabSelect({ value, options, disabled, ariaLabel, onChange }) {
  return h(
    'select',
    {
      className: 'rl-select',
      value: value,
      disabled: disabled === true,
      'aria-label': ariaLabel,
      onChange: onChange,
    },
    options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
  );
}

/** Label + control + optional hint. */
function LabField({ label, hint, children }) {
  return h(
    'label',
    { className: 'rl-field' },
    label ? h('span', { className: 'rl-label' }, label) : null,
    children,
    hint ? h('span', { className: 'rl-hint' }, hint) : null,
  );
}

/** Label/value row used by the repository summary and inspector readbacks. */
function LabInfoRow({ label, value, mono }) {
  return h(
    'div',
    { className: 'rl-info-row' },
    h('span', { className: 'rl-info-label' }, label),
    h('span', { className: 'rl-info-value' + (mono === true ? ' rl-mono' : '') }, value === '' || value === null || value === undefined ? '—' : value),
  );
}

/** Loading line with spinner. */
function LabLoading({ label }) {
  return h(
    'div',
    { className: 'rl-loading-row', role: 'status' },
    h('span', { className: 'rl-spinner', 'aria-hidden': true }),
    h('span', null, label),
  );
}

/** Status dot shared by the rail and the canvas cards. */
function StatusDot({ status }) {
  return h('span', { className: 'rl-dot rl-dot-' + status, 'aria-hidden': true });
}

/** Host repo error codes the wizard renders with a fixed translation. */
const REPO_ERROR_CODES = [
  'invalid_repo', 'not_git', 'bare', 'bad_path', 'no_commits',
  'repo_not_found', 'repo_not_root', 'repo_index_not_empty', 'repo_init_failed', 'remote_invalid', 'remote_clone_failed',
  'remote_cache_invalid', 'git_missing', 'git_failed',
  'git_install_unconfirmed', 'git_install_unsupported', 'git_install_failed',
];

/** Map a Host repo error code to a localized wizard message when known. */
function localizedRepoError(error, t) {
  if (error instanceof LabRequestError && REPO_ERROR_CODES.indexOf(error.code) >= 0) {
    return t('wizard.repo.error.' + error.code);
  }
  return describeError(error, t);
}

/** One localized remediation line for a known repo error code ('' when absent). */
function repoErrorHint(error, t) {
  if (!(error instanceof LabRequestError)) return '';
  const key = 'wizard.repo.hint.' + error.code;
  const text = t(key);
  return text === key ? '' : text;
}
// #endregion
