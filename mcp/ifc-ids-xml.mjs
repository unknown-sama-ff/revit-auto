// IDS 1.0 rule normalization, not a general XSD validator. Never load schemas,
// expand user-defined entities, or discard a constraint and evaluate a weaker rule.
import { XMLParser } from 'fast-xml-parser';

const IDS = 'http://standards.buildingsmart.org/IDS';
const XSD = 'http://www.w3.org/2001/XMLSchema';
const XSI = 'http://www.w3.org/2001/XMLSchema-instance';

function reject(code = 'IDS_XML_INVALID') {
  throw Object.assign(new Error(code), { code });
}

class Unsupported extends Error {}
function unsupported(reason = 'unsupported_ids_construct') {
  throw new Unsupported(reason);
}

// Decode a single character per reference, once, after parsing. CDATA is literal.
const escapes = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function characters(raw) {
  return raw.replace(/&(?:(amp|lt|gt|quot|apos|#x[\da-fA-F]{1,8}|#\d{1,8});)?/gu, (_, ref) => {
    if (!ref) reject();
    if (!ref.startsWith('#')) return escapes[ref];
    const n = Number(ref.slice(1).replace(/^x/u, '0x'));
    if (![9, 10, 13].includes(n) && (n < 32 || n > 0x10ffff ||
        (n >= 0xd800 && n <= 0xdfff) || n === 0xfffe || n === 0xffff)) reject();
    return String.fromCodePoint(n);
  });
}

function qname(raw, ns) {
  const parts = raw.split(':');
  if (parts.length > 2 || parts.includes('')) reject();
  const prefix = parts.length === 2 ? parts[0] : '';
  if (prefix && !ns.get(prefix)) reject();
  return { name: parts.at(-1), uri: ns.get(prefix) ?? '' };
}

// Preserve order and namespace bindings (including local prefix overrides).
// Prefix stripping alone would let extension elements masquerade as IDS facets.
function element(record, parent, depth = 1) {
  if (depth > 24) reject('IDS_XML_LIMIT');
  const tag = Object.keys(record).find(key => key !== ':@');
  if (!tag || !Array.isArray(record[tag])) reject();
  const attrs = Object.create(null);
  const ns = new Map(parent);
  const entries = Object.entries(record[':@'] ?? {});
  if (entries.length > 48 || tag.length > 256) reject('IDS_XML_LIMIT');
  for (const [key, raw] of entries) {
    if (key.length > 256 || raw.length > 65536) reject('IDS_XML_LIMIT');
    if (key === 'xmlns' || key.startsWith('xmlns:')) {
      const prefix = key.slice(6);
      const uri = characters(raw);
      if (prefix === 'xmlns' || prefix.includes(':') || (prefix === 'xml') !== (uri === ns.get('xml')) ||
          (key !== 'xmlns' && (!prefix || !uri))) reject();
      ns.set(prefix, uri);
    } else attrs[key] = characters(raw);
  }
  if (ns.size > 32) reject('IDS_XML_LIMIT');
  for (const key of Object.keys(attrs)) {
    if (key.includes(':')) {
      const { name, uri } = qname(key, ns);
      if (uri === XSI && name === 'schemaLocation') delete attrs[key]; // advisory, no I/O
    }
  }
  const children = [];
  let text = '';
  for (const child of record[tag]) {
    if (Object.hasOwn(child, '#text')) text += characters(child['#text']);
    else if (Object.hasOwn(child, '#cdata')) text += child['#cdata'][0]?.['#text'] ?? '';
    else children.push(element(child, ns, depth + 1));
  }
  return { ...qname(tag, ns), attrs, ns, text, children };
}

function documentRoot(text) {
  if (typeof text !== 'string' || !text.trim()) reject();
  if (Buffer.byteLength(text) > 10 * 1024 * 1024) reject('IDS_XML_LIMIT');
  if (/<!\s*(?:DOCTYPE|ENTITY)/iu.test(text)) reject('IDS_XML_UNSAFE');
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|<!(?!--|\[CDATA\[)/u.test(text)) reject();
  // Bound the number of tags/attributes before allocating the ordered tree.
  let count = 0, previous = 0;
  for (const match of text.matchAll(/[<=>]/gu)) {
    if (++count > 200000 || match.index - previous > 131072) reject('IDS_XML_LIMIT');
    if (match[0] !== '=') previous = match.index;
  }
  if (text.length - previous > 131072) reject('IDS_XML_LIMIT');
  let parsed;
  try {
    parsed = new XMLParser({
      processEntities: false, htmlEntities: false,
      preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '',
      ignoreDeclaration: true, ignorePiTags: true, cdataPropName: '#cdata',
      parseTagValue: false, parseAttributeValue: false, trimValues: false,
      maxNestedTags: 24, jPath: false,
    }).parse(text, true);
  } catch {
    reject(); // never echo XML fragments, paths or parser internals
  }
  if (parsed.length !== 1) reject();
  const root = element(parsed[0], new Map([['xml', 'http://www.w3.org/XML/1998/namespace']]));
  if (root.name !== 'ids' || (root.uri && root.uri !== IDS)) reject();
  return root;
}

function check(node, attributes = [], children = [], literal = false) {
  if ((!literal && node.text.trim()) || Object.keys(node.attrs).some(k => !attributes.includes(k)) ||
      node.children.some(c => c.uri !== node.uri || !children.includes(c.name))) unsupported();
}

function child(node, name, required = true) {
  const matches = node.children.filter(c => c.name === name && c.uri === node.uri);
  if (matches.length > 1 || (required && !matches.length)) reject();
  return matches[0];
}

function integer(raw) {
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(Number(raw))) reject();
  return Number(raw);
}

function occurs(attrs) {
  const result = {};
  if (attrs.minOccurs !== undefined) result.minOccurs = integer(attrs.minOccurs);
  if (attrs.maxOccurs !== undefined) {
    result.maxOccurs = attrs.maxOccurs === 'unbounded' ? 'unbounded' : integer(attrs.maxOccurs);
    if (result.maxOccurs < result.minOccurs) reject();
  }
  return result;
}

const lengths = ['length', 'minLength', 'maxLength'];
const bounds = ['minInclusive', 'maxInclusive', 'minExclusive', 'maxExclusive'];

function restriction(node) {
  const reason = 'unsupported_xsd_restriction';
  if (node.uri !== XSD || node.name !== 'restriction' || !node.children.length ||
      node.text.trim() || Object.keys(node.attrs).some(k => k !== 'base')) unsupported(reason);
  const result = {};
  if (node.attrs.base !== undefined) {
    const { name, uri } = qname(node.attrs.base, node.ns);
    if (uri !== XSD) unsupported(reason);
    result.base = name;
  }
  for (const rule of node.children) {
    const { name, attrs: { value } } = rule;
    if (rule.uri !== XSD || value === undefined || Object.keys(rule.attrs).length !== 1 ||
        rule.children.length || rule.text.trim()) unsupported(reason);
    if (name === 'enumeration') {
      (result.enumeration ??= []).push(value);
      if (result.enumeration.length > 256) reject('IDS_XML_LIMIT');
    } else if (Object.hasOwn(result, name)) unsupported(reason);
    else if (name === 'pattern') {
      if (!value || value.length > 256) unsupported('unsupported_or_unsafe_regex_pattern');
      result.pattern = value; // shared safe matcher checks syntax and complexity
    } else if (lengths.includes(name)) result[name] = integer(value);
    else if (bounds.includes(name)) {
      if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?$/u.test(value) || !Number.isFinite(Number(value))) unsupported(reason);
      result[name] = Number(value);
    } else unsupported(reason);
  }
  return result;
}

function valueOf(node) {
  if (node.text.trim() || Object.keys(node.attrs).length || node.children.length !== 1) unsupported();
  const [value] = node.children;
  if (value.uri !== node.uri || value.name !== 'simpleValue') return restriction(value);
  check(value, [], [], true);
  return value.text;
}

const fields = new Map([
  ['entity', ['name', 'predefinedType?']],
  ['attribute', ['name', 'value?']],
  ['property', ['propertySet', 'baseName', 'value?']],
  ['classification', ['system', 'value?']],
  ['material', ['value?']],
  ['partOf', ['entity']],
]);

function facet(node, requirement) {
  const keys = fields.get(node.name);
  if (!keys) unsupported('unsupported_ids_facet');
  const allowed = requirement ? ['cardinality', 'minOccurs', 'maxOccurs', 'instructions', 'uri'] : [];
  const result = { facet: node.name };
  const { attrs } = node;
  if (node.name === 'property') allowed.push('dataType');
  if (node.name === 'partOf') allowed.push('relation');
  check(node, allowed, keys.map(k => k.replace('?', '')));
  if (attrs.dataType !== undefined) result.dataType = attrs.dataType;
  if (attrs.relation !== undefined) result.relation = attrs.relation.trim().replace(/\s+/gu, ' ');
  if (attrs.cardinality !== undefined) result.cardinality = attrs.cardinality;
  if (attrs.minOccurs !== undefined || attrs.maxOccurs !== undefined) {
    const { minOccurs, maxOccurs } = occurs(attrs);
    if ((minOccurs ?? 0) > 1 || (typeof maxOccurs === 'number' && maxOccurs > 1)) unsupported();
    const derived = maxOccurs === 0 ? 'prohibited' : minOccurs === 0 ? 'optional' : 'required';
    if (result.cardinality !== undefined && result.cardinality !== derived) reject();
    result.cardinality = derived;
  }
  for (const key of keys) {
    const name = key.replace('?', '');
    const item = child(node, name, !key.endsWith('?'));
    if (!item) continue;
    if (name === 'entity') {
      const { facet: _, ...entity } = facet(item, false);
      result.entity = entity;
    } else result[name] = valueOf(item);
  }
  return result;
}

function facets(node, requirement) {
  if (!node) return [];
  if (node.children.length > 64) reject('IDS_XML_LIMIT');
  if (node.children.some(c => c.uri !== node.uri || !fields.has(c.name))) unsupported('unsupported_ids_facet');
  check(node, requirement ? ['description'] : ['minOccurs', 'maxOccurs'], [...fields.keys()]);
  return node.children.map(c => facet(c, requirement));
}

function specification(node) {
  const { name, ifcVersion } = node.attrs;
  if (!name?.trim()) reject();
  const spec = { name };
  if (ifcVersion?.trim()) {
    if (ifcVersion.length > 256) reject('IDS_XML_LIMIT');
    spec.ifcVersion = ifcVersion.trim().split(/\s+/u);
  }
  try {
    check(node, ['name', 'ifcVersion', 'identifier', 'description', 'instructions', 'minOccurs', 'maxOccurs'],
      ['applicability', 'requirements']);
    const app = child(node, 'applicability');
    const occurrence = occurs(node.attrs);
    for (const [key, value] of Object.entries(occurs(app.attrs))) {
      if (Object.hasOwn(occurrence, key) && occurrence[key] !== value) reject();
      occurrence[key] = value;
    }
    const applicability = facets(app, false);
    const requirements = facets(child(node, 'requirements', false), true);
    if (!node.uri) unsupported('missing_ids_namespace');
    if (!spec.ifcVersion) unsupported('missing_ids_ifc_version');
    if (spec.ifcVersion.some(v => !['IFC2X3', 'IFC4', 'IFC4X3_ADD2'].includes(v))) unsupported('unsupported_ifc_version');
    return { ...spec, ...occurrence, applicability, requirements };
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    return { ...spec, applicability: [], requirements: [], unsupported: e.message };
  }
}

export function parseIdsXml(text) {
  const root = documentRoot(text);
  const container = child(root, 'specifications');
  const incomplete = new Set();
  if (!root.uri) incomplete.add('missing_ids_namespace');
  try {
    check(root, [], ['info', 'specifications']);
    check(container, [], ['specification']);
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    incomplete.add(e.message);
  }
  if (container.children.length > 256) reject('IDS_XML_LIMIT');
  const specifications = container.children
    .filter(n => n.name === 'specification' && n.uri === root.uri)
    .map(specification);
  if (!specifications.length) reject();
  for (const spec of specifications) if (spec.unsupported) incomplete.add(spec.unsupported);
  return { specifications, incomplete: [...incomplete] };
}
