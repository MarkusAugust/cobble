import { describe, expect, test } from "bun:test"
import { JavaModel, parseJava, parseKotlin } from "../../../src/core"

// Small sources and the attributes each view gets from them, one case per way of passing
// attributes the model has to tell apart. An expected entry is `name:type`, or just `name` where
// the type isn't the point. Every attribute must also point inside its key's quotes.

interface Case {
  name: string
  source: string
  /** Attributes per view; a view missing here must not be found. */
  views: Record<string, string[]>
}

const javaClass = (body: string) => `package a;\nclass C {\n${body}\n}`
const route = (body: string) => `package a\nfun Route.f() {\n  get("/") {\n${body}\n  }\n}`

const JAVA: Case[] = [
  {
    name: "two controllers rendering one view keep the first of a repeated name",
    source:
      'package a;\n@Controller\nclass A {\n  @GetMapping("/a") String a(Model model) { model.addAttribute("user", 1); return "v"; }\n}\n@Controller\nclass B {\n  @GetMapping("/b") String b(Model model) { model.addAttribute("user", "s"); return "v"; }\n}',
    views: { v: ["user:Integer"] },
  },
  {
    name: "methods with the same name in two classes are read apart",
    source:
      'package a;\nclass A {\n  void page(Context ctx) { ctx.render("a", Map.of("x", 1)); }\n}\nclass B {\n  void page(Context ctx) { ctx.render("b", Map.of("y", 2)); }\n}',
    views: { a: ["x:Integer"], b: ["y:Integer"] },
  },
  {
    // In Java `template = "v"` is an assignment, not a named argument; it isn't followed.
    name: "Java has no named arguments",
    source: javaClass(
      '  String template;\n  void f(Context ctx) { ctx.render(template = "v", Map.of("a", 1)); }',
    ),
    views: {},
  },
  {
    name: "a template asked for by a name that isn't a string doesn't replace the last one",
    source: javaClass(
      '  void f(PebbleEngine engine, Writer w, String name) {\n    PebbleTemplate t = engine.getTemplate("v");\n    PebbleTemplate u = engine.getTemplate(name);\n    t.evaluate(w, Map.of("a", 1));\n  }',
    ),
    views: { v: ["a:Integer"] },
  },
  {
    name: "an entry compared or wrapped is not an entry of Map.ofEntries",
    source: javaClass(
      '  void f(Context ctx, Map.Entry<String, Object> x, Map.Entry<String, Object> y) { ctx.render("v", Map.ofEntries(entry("a", 1) == x ? x : y)); }\n  void g(Context ctx) { ctx.render("w", Map.ofEntries(tuple("a", entry()))); }\n  void h(Context ctx) { ctx.render("u", Map.ofEntries(entry("a", 1), copy(entry("b", 2)))); }',
    ),
    views: { v: [], w: [], u: ["a:Integer"] },
  },
  {
    name: "a string key holding `to` in Java",
    source: javaClass('  void f(Context ctx) { ctx.render("v", Map.of("go to", 1, "b", 2)); }'),
    views: { v: ["go to:Integer", "b:Integer"] },
  },
  {
    // Four steps from `a` to its map is past the depth limit; `d` itself is still read whole,
    // though it was first looked up as the end of that chain.
    name: "a chain of local variables past the depth limit, and its last map on its own",
    source: javaClass(
      '  void f(Context ctx) {\n    Map<String, Object> d = Map.of("x", 1);\n    Map<String, Object> c = d;\n    Map<String, Object> b = c;\n    Map<String, Object> a = b;\n    ctx.render("v", a);\n    ctx.render("w", d);\n  }',
    ),
    views: { v: [], w: ["x:Integer"] },
  },
  {
    name: "a local map's first initializer counts",
    source: javaClass(
      '  void f(Context ctx) {\n    Map<String, Object> m = Map.of("a", 1);\n    m = Map.of("b", 2);\n    ctx.render("v", m);\n  }',
    ),
    views: { v: ["a:Integer"] },
  },
  {
    name: "type arguments nested three levels, and a wildcard",
    source:
      'package a;\n@Controller\nclass C {\n  @GetMapping("/a") String a(Model model) {\n    model.addAllAttributes(Map.<String, List<?>>of("w", List.of()));\n    model.addAttribute("h", new HashMap<List<String>, Object>());\n    return "a";\n  }\n  void f(Context ctx) { ctx.render("v", Map.<String, Map<String, List<Item>>>of("a", Map.of())); }\n}',
    views: { a: ["w:List<Object>", "h:HashMap<List<String>, Object>"], v: ["a"] },
  },
  {
    name: "a map passed to addAllAttributes doesn't change how the next value's type is read",
    source:
      'package a;\n@Controller\nclass C {\n  @GetMapping("/a") String a(Model model) {\n    model.addAllAttributes(Map.of("x", 1));\n    model.addAttribute("m", Map.of("k", 2));\n    return "a";\n  }\n}',
    views: { a: ["x:Integer", "m:Map<Object, Object>"] },
  },
  {
    name: "a name after a digit is part of a number, not a variable",
    source: javaClass(
      '  void f(Context ctx, boolean c, long z) {\n    long n = c ? 1L : (z = 5);\n    Map<String, Object> L = Map.of("a", 1);\n    ctx.render("v", L);\n  }',
    ),
    views: { v: ["a:Integer"] },
  },
  {
    name: "a key built from a string and more is no key",
    source:
      'package a;\n@Controller\nclass C {\n  @GetMapping("/a") String a(Model model, String id) {\n    model.addAttribute("user" + id, 1);\n    return "a";\n  }\n}',
    views: { a: [] },
  },
  {
    // The type of `new int[]{…}` reads as `int`; the point here is the keys after its braces.
    name: "an array with braces as a value",
    source: javaClass(
      '  void f(Context ctx) { ctx.render("v", Map.of("a", new int[]{1, 2}, "b", 3)); }',
    ),
    views: { v: ["a", "b:Integer"] },
  },
  {
    name: "comparisons among the arguments are not type arguments",
    source: javaClass(
      '  void f(Context ctx, int x, int y, int z) { ctx.render("v", Map.of("a", x < y, z > 0 ? K1 : K2, 1, "c", 2)); }\n  void g(Context ctx, int i, int n, int m) { ctx.render("w", Map.of("a", i<n, "b", m>0)); }',
    ),
    views: { v: ["a", "c:Integer"], w: ["a", "b"] },
  },
]

const KOTLIN: Case[] = [
  {
    name: "an argument that compares with == is not a named argument",
    source: route('    call.respondTemplate("v", mapOf("a" to 1), model == null)'),
    views: { v: ["a:Integer"] },
  },
  {
    name: "a third positional argument doesn't take the model's place",
    source: route('    call.respond(PebbleContent("v", mapOf("a" to 1), Locale.US))'),
    views: { v: ["a:Integer"] },
  },
  {
    // `extra` is a parameter, whose keys can't be known, so only the literal's keys count.
    name: "a map plus a map the model can't read",
    source:
      'package a\nfun Route.f(extra: Map<String, Any>) {\n  get("/") { call.respondTemplate("v", mapOf("a" to 1) + extra) }\n}',
    views: { v: ["a:Integer"] },
  },
  {
    name: "a local map with a declared type",
    source: route(
      '    val m: Map<String, Any> = mapOf("a" to 1)\n    call.respondTemplate("v", m)',
    ),
    views: { v: ["a:Integer"] },
  },
  {
    name: "an index assignment after a put of the same key gives the later type",
    source: route(
      '    val m = mutableMapOf<String, Any>()\n    m.put("a", "s")\n    m["a"] = 1\n    call.respondTemplate("v", m)',
    ),
    views: { v: ["a:Integer"] },
  },
  {
    name: "a trailing comma after the last argument",
    source:
      'package a\n@Controller\nclass K {\n  @GetMapping("/a") fun a(model: Model): String {\n    model.addAllAttributes(mapOf("a" to 1),)\n    return "a"\n  }\n}',
    views: { a: ["a:Integer"] },
  },
]

function check(source: string, kotlin: boolean, views: Record<string, string[]>) {
  const file = kotlin ? parseKotlin(source, "/K.kt") : parseJava(source, "/C.java")
  const model = new JavaModel([file])
  for (const view of model.viewNames()) expect(Object.keys(views)).toContain(view)
  for (const [view, expected] of Object.entries(views)) {
    const attributes = model.attributesForView(view)
    expect(
      attributes.map((a, i) => (expected[i]?.includes(":") ? `${a.name}:${a.type.raw}` : a.name)),
    ).toEqual(expected)
    for (const a of attributes)
      expect(source.slice(a.offset - 1, a.offset + a.name.length + 1)).toBe(`"${a.name}"`)
  }
}

describe("attribute forms, case by case", () => {
  for (const c of JAVA) test(`Java: ${c.name}`, () => check(c.source, false, c.views))
  for (const c of KOTLIN) test(`Kotlin: ${c.name}`, () => check(c.source, true, c.views))
})
