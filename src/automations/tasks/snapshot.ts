/**
 * Runs inside the page and only reads it. It is text, not a function: a compiler may add helpers that do not exist
 * there. Password values are never read, and no value leaves with a snapshot.
 */
export const SNAPSHOT = String.raw`(() => {
  const clean = (text) => (text || "").replace(/\s+/g, " ").trim();
  const visible = (element) => {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && !element.closest("[aria-hidden=true],[inert]") &&
      element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  };
  const label = (element) => {
    const by = element.getAttribute("aria-labelledby");
    const named = by && by.split(/\s+/).map((id) => clean((document.getElementById(id) || {}).innerText)).join(" ");
    if (clean(named)) return clean(named);
    if (clean(element.getAttribute("aria-label"))) return clean(element.getAttribute("aria-label"));
    if (element.labels && element.labels.length) {
      const copy = element.labels[0].cloneNode(true);
      copy.querySelectorAll("select,textarea,input,button").forEach((child) => child.remove());
      if (clean(copy.textContent)) return clean(copy.textContent);
    }
    if (element.matches("input[type=submit],input[type=button]")) return clean(element.value);
    if (!element.matches("input,select,textarea") && clean(element.innerText)) return clean(element.innerText);
    return clean(element.getAttribute("placeholder") || element.getAttribute("title"));
  };
  const role = (element) => {
    const own = element.getAttribute("role");
    if (["link", "button", "textbox", "combobox"].includes(own)) return own;
    if (element.matches("a")) return "link";
    if (element.matches("button,input[type=submit],input[type=button]")) return "button";
    if (element.matches("select")) return element.multiple ? "" : "combobox";
    if (element.matches("input[type=file]")) return "file";
    if (element.matches("textarea,input:not([type]),input[type=text],input[type=date],input[type=search],input[type=number],input[type=email],input[type=tel]")) return "textbox";
    return "";
  };
  const elements = [...document.querySelectorAll("a[href],button,input,select,textarea,[role=button],[role=link],[role=textbox],[role=combobox]")]
    .filter((element) => role(element) && !element.disabled && !element.readOnly && visible(element)).slice(0, 200);
  const controls = elements.map((element) => {
    const hint = clean(element.getAttribute("placeholder")).toLowerCase();
    return {
      role: role(element), name: label(element).slice(0, 120),
      required: !!element.required || element.getAttribute("aria-required") === "true",
      options: element.matches("select") ? [...element.options].filter((o) => o.value !== "" && !o.disabled).map((o) => clean(o.text).slice(0, 80)).slice(0, 60) : undefined,
      format: element.type === "date" ? "iso" : /^(dd|gg)[/.-]mm/.test(hint) ? "dmy" : undefined,
    };
  });
  const kinds = "tr,li,article,[role=row],[role=listitem],[role=article]";
  const rows = [...document.querySelectorAll(kinds)].filter((row) => visible(row) && !row.querySelector(kinds)).slice(0, 100)
    .map((row) => ({
      lines: row.innerText.split(/[\n\t]+/).map(clean).filter(Boolean).slice(0, 30).map((text) => text.slice(0, 200)),
      controls: elements.flatMap((element, index) => row.contains(element) ? [index] : []),
    }));
  const details = [];
  document.querySelectorAll("dt").forEach((term) => {
    if (term.nextElementSibling && term.nextElementSibling.matches("dd") && visible(term)) {
      details.push([clean(term.innerText), clean(term.nextElementSibling.innerText)]);
    }
  });
  document.querySelectorAll("tr").forEach((row) => {
    if (row.cells.length === 2 && row.cells[0].matches("th") && visible(row)) details.push([clean(row.cells[0].innerText), clean(row.cells[1].innerText)]);
  });
  const heading = document.querySelector("h1,h2,[role=heading]");
  return { elements, data: {
    path: location.pathname, origin: location.origin, controls, rows, details: details.slice(0, 60),
    heading: heading ? clean(heading.innerText).slice(0, 120) : "",
    text: (document.body ? document.body.innerText : "").slice(0, 8000),
    signIn: [...document.querySelectorAll("input[type=password]")].some(visible),
  } };
})()`;
