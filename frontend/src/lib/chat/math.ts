/**
 * Loaded only when an answer holds math. Temml writes MathML, which the browser draws itself. Its few inline
 * styles travel as `data-css` and are set through the DOM, because the page's CSP forbids `style=` in markup.
 */
import temml from "temml";
import "temml/dist/Temml-Local.css";

export function math(tex: string, display: boolean): string {
  return temml.renderToString(tex, { displayMode: display, throwOnError: false, trust: false }).replaceAll(' style="', ' data-css="');
}
