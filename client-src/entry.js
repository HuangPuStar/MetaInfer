/**
 * MetaInfer Research Lab — Client half (M1: project wizard + DAG workspace).
 *
 * Loaded by the Web shell through the ModuleLoader bundle format: `factory` is
 * lazy and free of side effects; everything is registered from `apply` so plugin
 * unload removes the page, the sidebar entry and the dictionaries together.
 *
 * The panel is a full-page `main` slot occupant. It keeps only local UI state
 * (selected project / node); authoritative project, DAG and event state always
 * comes from the Host HTTP routes polled below. Visible copy goes through the
 * `metainferLab` Client locale namespace; chrome colors come from
 * `--dsw-alias-*` theme tokens only.
 */
window.__ModuleLoader__.load({
  id: 'dsh-metainfer-research-lab',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // @metainfer-body
    return exported;
  },
});
