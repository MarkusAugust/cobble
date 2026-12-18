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
  {
    name: "a fully qualified java.util.Map.of",
    source: javaClass('  void f(Context ctx) { ctx.render("v", java.util.Map.of("a", 1)); }'),
    views: { v: ["a:Integer"] },
  },
  {
    name: "copies of a map into other map classes",
    source: javaClass(
      '  void f(Context ctx) {\n    ctx.render("v", new LinkedHashMap<>(Map.of("a", 1)));\n    ctx.render("w", new TreeMap<>(Map.of("b", 1)));\n    ctx.render("u", new ConcurrentHashMap<>(Map.of("c", 1)));\n    ctx.render("t", ImmutableMap.copyOf(Map.of("d", 1)));\n  }',
    ),
    views: { v: ["a:Integer"], w: ["b:Integer"], u: ["c:Integer"], t: ["d:Integer"] },
  },
  {
    name: "a copy made from a local map later doesn't change it",
    source: javaClass(
      '  void f(Context ctx) {\n    Map<String, Object> m = Map.of("a", 1);\n    ctx.render("v", m);\n    Map<String, Object> n = new HashMap<>(m);\n  }',
    ),
    views: { v: ["a:Integer"] },
  },
  {
    // A handler lists each name once, the first time it is added, whatever adds it.
    name: "attributes added again, from maps, inline or local",
    source:
      'package a;\n@Controller\nclass C {\n  @GetMapping("/a") String a(Model model) {\n    model.addAttribute("a", 1);\n    model.addAttribute("a", "s");\n    model.addAllAttributes(Map.of("a", 2, "b", 3));\n    model.addAllAttributes(Map.of("c", 4));\n    model.addAllAttributes(Map.of("f", 4));\n    Map<String, Object> p = Map.of("d", 5);\n    Map<String, Object> q = Map.of("e", 6);\n    model.addAllAttributes(p);\n    model.addAllAttributes(q);\n    return "a";\n  }\n}',
    views: { a: ["a:Integer", "b:Integer", "c:Integer", "f:Integer", "d:Integer", "e:Integer"] },
  },
  {
    name: "a ModelMap made with one attribute and given more",
    source:
      'package a;\n@Controller\nclass C {\n  @GetMapping("/p") ModelAndView p(Product printable) {\n    LocalDateTime printedAt = LocalDateTime.now();\n    ModelMap printModel = new ModelMap("printable", printable)\n        .addAttribute("printedAt", printedAt);\n    return new ModelAndView("p", printModel);\n  }\n  @GetMapping("/q") ModelAndView q() { return new ModelAndView("q", new ModelMap("a", 1).addAllAttributes(Map.of("b", 2))); }\n}',
    views: { p: ["printable:Product", "printedAt:LocalDateTime"], q: ["a:Integer", "b:Integer"] },
  },
  {
    name: "a map filled by double-brace initialisation",
    source:
      'package a;\n@Controller\nclass C {\n  @GetMapping("/s") String s(Model model) {\n    Preferences prefs = new Preferences("nb", true);\n    model.addAllAttributes(new HashMap<String, Object>() {{\n      put("preferences", prefs);\n      this.put("count", 1);\n      put(key, "ignored");\n    }});\n    return "s";\n  }\n}',
    views: { s: ["preferences:Preferences", "count:Integer"] },
  },
  {
    name: "puts in a nested double-brace map belong to that map",
    source: javaClass(
      '  void f(Context ctx) {\n    ctx.render("v", new HashMap<String, Object>() {{\n      put("a", new HashMap<String, Object>() {{ put("z", 1); }});\n      put("b", 2);\n    }});\n  }',
    ),
    views: { v: ["a:HashMap<String, Object>", "b:Integer"] },
  },
  {
    // A global attribute is offered in every view, so any name lists it.
    name: "a class of the user's own named Array",
    source:
      "package a;\n@ControllerAdvice\nclass G {\n  @ModelAttribute Array arr() { return null; }\n}\nclass Array {}",
    views: { any: ["array:Array"] },
  },
  {
    name: "a Java text block names the attribute without its first line break and indentation",
    source:
      'package a;\n@ControllerAdvice\nclass G {\n  @ModelAttribute("""\n      user""") User u() { return null; }\n}',
    views: { any: ["user:User"] },
  },
  {
    name: "a reactive value of unknown or generic type",
    source:
      "package a;\n@ControllerAdvice\nclass G {\n  @ModelAttribute Mono<?> any() { return null; }\n  @ModelAttribute Mono<List<Account>> accounts() { return null; }\n}",
    views: { any: ["objectMono:Mono<?>", "listMono:Mono<List<Account>>"] },
  },
  {
    name: "ModelMaps: a lone value, a qualified class, and attributes added after",
    source:
      'package a;\nclass C {\n  void f(Context ctx) {\n    ctx.render("a", new ModelMap("hello"));\n    ctx.render("b", new org.springframework.ui.ModelMap("b", 1));\n    ctx.render("c", new ModelMap().addAttribute("c", 1));\n    ctx.render("d", new ModelMap().mergeAttributes(Map.of("d", 1)));\n  }\n}',
    views: { a: [], b: ["b:Integer"], c: ["c:Integer"], d: ["d:Integer"] },
  },
  {
    // In Java a call without a receiver is the class's own method, and `model.` may end a line.
    name: "a Java handler's own addAttribute, and a call split after the dot",
    source:
      'package a;\n@Controller\nclass C {\n  @GetMapping("/a") String a(Model model) {\n    addAttribute("helper", 1);\n    model.\n      addAttribute("dot", 1);\n    return "a";\n  }\n  void addAttribute(String k, Object v) {}\n}',
    views: { a: ["dot:Integer"] },
  },
  {
    // The statements in an `if` are the initializer's own; a lambda's or a class's are not.
    name: "puts in control flow inside a double-brace initializer",
    source: javaClass(
      '  void f(Context ctx, boolean c, List<String> l) {\n    ctx.render("v", new HashMap<String, Object>() {{\n      put("a", 1);\n      if (c) { put("x", 1); } else { put("y", 2); }\n      for (String s : l) { put("f", s); }\n      try { put("t", 1); } finally { put("u", 1); }\n      l.forEach(s -> { put("z", s); });\n      Runnable r = new Runnable() { public void run() { put("w", 1); } };\n    }});\n  }',
    ),
    views: { v: ["a:Integer", "x:Integer", "y:Integer", "f:String", "t:Integer", "u:Integer"] },
  },
  {
    name: "the depth limit through a double-brace local, and within it",
    source:
      'package a;\nclass C {\n  void f(Context ctx) {\n    Map<String, Object> d = new HashMap<String, Object>() {{ put("x", 1); }};\n    Map<String, Object> c = d;\n    Map<String, Object> b = c;\n    ctx.render("v", b);\n  }\n}\n\nclass D {\n  void f(Context ctx) {\n    Map<String, Object> d = new HashMap<String, Object>() {{ put("x", 1); }};\n    Map<String, Object> c = d;\n    ctx.render("v", c);\n    ctx.render("w", d);\n  }\n}',
    views: { v: ["x:Integer"], w: ["x:Integer"] },
  },
  {
    name: "a raw reactive type, and one of a class whose name starts with two capitals",
    source:
      "package a;\n@ControllerAdvice\nclass G {\n  @ModelAttribute Mono raw() { return null; }\n  @ModelAttribute Mono<URL> url() { return null; }\n}",
    views: { any: ["objectMono:Mono", "URLMono:Mono<URL>"] },
  },
  {
    // Trailing spaces go, the closing quotes' line counts for the indentation, blank lines
    // don't, and spaces before the opening line break are allowed.
    name: "Java text blocks as the compiler reads them",
    source:
      'package a;\n@ControllerAdvice\nclass G {\n  @ModelAttribute("""\n      a   """) A a() { return null; }\n  @ModelAttribute("""\n      b\n    """) B b() { return null; }\n  @ModelAttribute("""\n    c\n\n    """) C c() { return null; }\n  @ModelAttribute("""   \n    d""") D d() { return null; }\n}',
    views: { any: ["a:A", "  b\n:B", "c\n\n:C", "d:D"] },
  },
  {
    name: "Java text blocks in files with CRLF and lone CR line breaks",
    source:
      'package a;\r\n@ControllerAdvice\r\nclass G {\r\n  @ModelAttribute("""\r\n      e""") E e() { return null; }\r\n  @ModelAttribute("""\r\n      f\r\n      g""") F f() { return null; }\r\n}\r',
    views: { any: ["e:E", "f\ng:F"] },
  },
  {
    name: "a Java text block in a file with lone CR line breaks",
    source:
      'package a;\r@ControllerAdvice\rclass G {\r  @ModelAttribute("""\r      f\r      g""") F f() { return null; }\r}\r',
    views: { any: ["f\ng:F"] },
  },
  {
    // Statements that look like `Type name =`, `Type name;` or `Type name:` but start with a
    // keyword declare nothing, so the field's type counts.
    name: "yield, do and case before a name are no declarations",
    source:
      'package a;\n@Controller\nclass C {\n  User u;\n  @GetMapping("/a") String a(Model model, int k) {\n    int n = switch (k) { default -> { yield u; } };\n    model.addAttribute("a", u);\n    return "a";\n  }\n  @GetMapping("/b") String b(Model model) {\n    do u = next(); while (u == null);\n    model.addAttribute("b", u);\n    return "b";\n  }\n  @GetMapping("/c") String c(Model model, Object k) {\n    switch (k) { case u: break; }\n    model.addAttribute("c", u);\n    return "c";\n  }\n}',
    views: { a: ["a:User"], b: ["b:User"], c: ["c:User"] },
  },
  {
    // In Java a `->` before a block is a switch arm only inside a switch; elsewhere it opens a
    // lambda's body, which is skipped.
    name: "a switch arm's block is read, a lambda's isn't",
    source: javaClass(
      '  void f(Context ctx, int k) {\n    ctx.render("v", new HashMap<String, Object>() {{\n      switch (k) { case 1 -> { put("s", 1); } default -> put("d", 2); }\n      Runnable r = () -> { put("z", 1); };\n    }});\n    ctx.render("w", new HashMap<String, Object>() {{\n      switch (k) { case 1 -> put("s", 1); }\n      Runnable r = () -> { put("z", 1); };\n    }});\n  }',
    ),
    // After the switch has closed, a `->` is a lambda's again.
    views: { v: ["s:Integer", "d:Integer"], w: ["s:Integer"] },
  },
  {
    name: "a classic switch's cases inside a double-brace initializer",
    source: javaClass(
      '  void f(Context ctx, int k) {\n    ctx.render("v", new HashMap<String, Object>() {{ switch (k) { case 1: put("s", 1); } }});\n  }',
    ),
    views: { v: ["s:Integer"] },
  },
  {
    // `return view` is no declaration, so the field's type counts.
    name: "a field used after addAttribute in a return",
    source:
      'package a;\n@Controller\nclass C {\n  String view;\n  @GetMapping("/n") String n(Model model, boolean c) {\n    model.addAttribute("n", view);\n    if (c) return view;\n    return "n";\n  }\n}',
    views: { n: ["n:String"] },
  },
  {
    // A for-each variable has its iterable's element type, also when written with `var`.
    name: "for-each variables, with var or a type, on one line or across lines",
    source:
      'package a;\n@Controller\nclass C {\n  @GetMapping("/a") String a(Model model, List<User> users) {\n    for (var u : users) { model.addAttribute("a", u); }\n    return "a";\n  }\n  @GetMapping("/b") String b(Model model, List<User> users) {\n    for (final User u : users) {\n      model.addAttribute("b", u);\n    }\n    return "b";\n  }\n  @GetMapping("/c") String c(Model model, Order[] orders) {\n    for (var o :\n        orders) { model.addAttribute("c", o); }\n    return "c";\n  }\n  @GetMapping("/d") String d(Model model, Map<String, User> m) {\n    for (var e : m.entrySet()) { model.addAttribute("d", e); }\n    return "d";\n  }\n  @GetMapping("/e") String e(Model model, List<User> users) {\n    for (@Nonnull final Named n : users) { model.addAttribute("e", n); }\n    for (@SuppressWarnings("x") var u : users) { model.addAttribute("f", u); }\n    return "e";\n  }\n}',
    // A written type counts, even a wider one than the element's.
    views: {
      a: ["a:User"],
      b: ["b:User"],
      c: ["c:Order"],
      d: ["d:Object"],
      e: ["e:Named", "f:User"],
    },
  },
  {
    // A lambda's body inside an `if` isn't read; a bare Java block runs in place, so it is, also
    // right inside an initializer and after a `case …:`.
    name: "lambdas and bare blocks inside control flow in a double-brace map",
    source:
      'package a;\nclass C {\n  void f(Context ctx, boolean c, int k) {\n    ctx.render("v", new HashMap<String, Object>() {{ put("a", 1); if (c) { Runnable r = () -> { put("x", 1); }; } }});\n    ctx.render("w", new HashMap<String, Object>() {{ if (c) {{ put("y", 1); }} }});\n    ctx.render("u", new HashMap<String, Object>() {{ { put("t", 1); } switch (k) { case 1: { put("k", 1); } } put("x", 0); { put("b", 1); } if (c) { put("x", 0); } { put("z", 1); } }});\n  }\n}',
    views: {
      v: ["a:Integer"],
      w: ["y:Integer"],
      u: ["t:Integer", "k:Integer", "x:Integer", "b:Integer", "z:Integer"],
    },
  },
  {
    // `throw err`, `else s = …`, `assert ok` and `return v` declare nothing.
    name: "throw, else, assert and return before a name are no declarations",
    source:
      'package a;\n@Controller\nclass C {\n  RuntimeException err;\n  String s;\n  Boolean ok;\n  Integer v;\n  @GetMapping("/a") String a(Model model, boolean c) {\n    model.addAttribute("e", err);\n    if (c) throw err;\n    if (c) s = "a"; else s = "b";\n    model.addAttribute("s", s);\n    assert ok : "x";\n    model.addAttribute("ok", ok);\n    { if (c) return v; }\n    String v = "";\n    model.addAttribute("v", v);\n    return "a";\n  }\n}',
    views: { a: ["e:RuntimeException", "s:String", "ok:Boolean", "v:String"] },
  },
  {
    // Only an anonymous class's initializer blocks run when it is made; its methods' bodies,
    // and a field's lambda, don't.
    name: "methods and fields of a double-brace class aren't its initializers",
    source: javaClass(
      '  void f(Context ctx) {\n    ctx.render("v", new HashMap<String, Object>() {{ put("a", 1); } void helper() { put("x", 2); } { put("b", 3); } Runnable r = () -> { put("y", 4); }; { put("c", 5); } });\n  }',
    ),
    views: { v: ["a:Integer", "b:Integer", "c:Integer"] },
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
  {
    name: "safe calls and other calls that keep a map's keys",
    source: route(
      '    val n = mapOf("a" to 1)\n    call.respondTemplate("v", n?.toMap())\n    call.respondTemplate("t", n?.plus("d" to 2))\n    call.respondTemplate("w", mapOf("b" to 1).toSortedMap())',
    ),
    views: { v: ["a:Integer"], t: ["a:Integer", "d:Integer"], w: ["b:Integer"] },
  },
  {
    // `toMap(destination)` puts the entries into the destination and returns it, so the keys
    // are there, along with whatever the destination held.
    name: "toMap into a destination keeps the keys",
    source:
      'package a\nfun Route.f(dest: MutableMap<String, Any>) {\n  get("/") {\n    call.respondTemplate("u", mapOf("c" to 1).toMap(dest))\n    call.respondTemplate("t", mapOf("d" to 1).toMap(HashMap()))\n  }\n}',
    views: { u: ["c:Integer"], t: ["d:Integer"] },
  },
  {
    name: "a pair added in up to three brackets, and not when something follows it",
    source: route(
      '    val m = mapOf("a" to 1)\n    call.respondTemplate("v", m + ((("b" to 2))))\n    call.respondTemplate("w", m + (((("c" to 3)))))\n    call.respondTemplate("u", m + ("d" to 4).copy())',
    ),
    views: { v: ["a:Integer", "b:Integer"], w: ["a:Integer"], u: ["a:Integer"] },
  },
  {
    // `to` is an infix call, which needs no space after a string.
    name: "a pair written without a space before `to`",
    source: route('    call.respondTemplate("v", mapOf("a"to 1, "b"to"x"))'),
    views: { v: ["a:Integer", "b:String"] },
  },
  {
    // Only `to` itself is the pair function; other infix functions that start with it are not.
    name: "infix functions whose names start with to",
    source: route(
      '    call.respondTemplate("v", mapOf("a" toPair 1))\n    call.respondTemplate("w", mapOf("b" to2 1))\n    call.respondTemplate("u", mapOf("c" to_ 1))',
    ),
    views: { v: [], w: [], u: [] },
  },
  {
    name: "+= with the map on the next line",
    source: route(
      '    val m = mutableMapOf<String, Any>()\n    m +=\n      mapOf("b" to 2)\n    call.respondTemplate("v", m)',
    ),
    views: { v: ["b:Integer"] },
  },
  {
    // Through `b`, `c` and `d` the map is past the depth limit, whether added with + or plus.
    name: "a chain of local maps added past the depth limit",
    source: route(
      '    val d = mapOf("x" to 1)\n    val c = d\n    val b = c\n    val m = mutableMapOf("a" to 0)\n    m += b\n    call.respondTemplate("v", m)\n    call.respondTemplate("w", mapOf("a" to 0).plus(b))\n    call.respondTemplate("u", mapOf("a" to 0) + b)',
    ),
    views: { v: ["a:Integer"], w: ["a:Integer"], u: ["a:Integer"] },
  },
  {
    name: "a map added to itself and passed again keeps the first type of each key",
    source:
      'package a\n@Controller\nclass K {\n  @GetMapping("/a") fun a(model: Model, @ModelAttribute("form") form: Form): String {\n    val m = mutableMapOf("a" to 1)\n    m += m\n    m.putAll(m)\n    model.addAllAttributes(m + m + mapOf("a" to "s"))\n    model.addAttribute("form", 1)\n    call.respondTemplate("v", m + m)\n    call.respondTemplate("v", m)\n    return "a"\n  }\n}',
    views: { v: ["a:Integer"], a: ["form:Form", "a:Integer"] },
  },
  {
    name: "buildMap with put and this[…] =, in Spring and in Ktor",
    source:
      'package a\n@Controller\nclass K {\n  @GetMapping("/e") fun e(): ModelAndView {\n    val rooms: List<String> = listOf("Rom 1")\n    val next: Event = Event()\n    val mav = ModelAndView("e")\n    mav.addAllObjects(\n      buildMap<String, Any> {\n        put("rooms", rooms)\n        this["nextEvent"] = next\n      },\n    )\n    return mav\n  }\n}\nfun Route.f(blog: Blog) {\n  get("/") {\n    call.respondTemplate(\n      "feed.peb",\n      buildMap {\n        put("feed", 1)\n        this["site"] = blog\n      },\n    )\n  }\n}',
    views: {
      e: ["rooms:List<String>", "nextEvent:Event"],
      "feed.peb": ["feed:Integer", "site:Blog"],
    },
  },
  {
    name: "a map filled in apply or also",
    source: route(
      '    call.respondTemplate("v", mutableMapOf<String, Any>().apply { put("k", 1); this["j"] = "s" })\n    call.respondTemplate("w", mutableMapOf<String, Any>().also { it.put("x", 1); it["y"] = 2 })',
    ),
    views: { v: ["k:Integer", "j:String"], w: ["x:Integer", "y:Integer"] },
  },
  {
    name: "attributes added in apply, with and also blocks",
    source:
      'package a\n@Controller\nclass K {\n  @GetMapping("/d") fun d(event: Event, venue: Branch): ModelAndView {\n    return ModelAndView("d").apply {\n      addObject("event", event)\n      addObject("venue", venue)\n    }\n  }\n  @GetMapping("/m") fun m(model: Model): String {\n    model.apply { addAttribute("a", 1) }\n    with(model) { addAttribute("b", "s") }\n    return "m"\n  }\n  @GetMapping("/x") fun x() = ModelAndView("x").also { it.addObject("c", 3) }\n}',
    views: { d: ["event:Event", "venue:Branch"], m: ["a:Integer", "b:String"], x: ["c:Integer"] },
  },
  {
    name: "Pair(…) as an entry, beside `to` pairs and after a comment",
    source:
      'package a\n@Controller\nclass K {\n  @GetMapping("/a") fun a(model: Model, archive: List<Event>): String {\n    model.addAllAttributes(linkedMapOf(Pair("archive", archive)))\n    return "a"\n  }\n}\nfun Route.f(headline: Headline, stats: Stats) {\n  get("/") {\n    call.respond(\n      PebbleContent(\n        "d.peb",\n        mapOf<String, Any>(\n          // the headline goes first\n          "headline" to headline,\n          Pair("stats", stats),\n        ),\n        locale = Locale.ENGLISH,\n      ),\n    )\n  }\n}',
    views: { a: ["archive:List<Event>"], "d.peb": ["headline:Headline", "stats:Stats"] },
  },
  {
    // Only the block's own statements fill the map; nested blocks fill other maps or none.
    name: "puts in nested blocks don't fill the outer map",
    source: route(
      [
        '    call.respondTemplate("a", buildMap { put("a", buildMap { put("z", 1) }); put("b", 2) })',
        '    call.respondTemplate("b", buildMap { put("a", mutableMapOf<String, Any>().apply { put("z", 1) }) })',
        '    call.respondTemplate("c", buildMap { put("a", 1); with(other) { this["z"] = 2 } })',
        "    val m = mutableMapOf<String, Any>()",
        '    call.respondTemplate("d", mutableMapOf<String, Any>().also { it.put("b", 2); listOf(m).forEach { it.put("z", 3) } })',
      ].join("\n"),
    ),
    views: { a: ["a", "b:Integer"], b: ["a"], c: ["a:Integer"], d: ["b:Integer"] },
  },
  {
    // Map.of takes keys and values, so a Pair is a value there, not an entry.
    name: "a Pair as a value of Java's Map.of",
    source: route('    call.respondTemplate("v", java.util.Map.of("k", Pair("a", 1)))'),
    views: { v: ["k"] },
  },
  {
    name: "a Kotlin raw string names the attribute as written",
    source:
      'package a\n@ControllerAdvice\nclass G {\n  @ModelAttribute("""user""") fun u(): User = User()\n}',
    views: { any: ["user:User"] },
  },
  {
    name: "block forms: capacity, safe call, this., putAll, it. and Pair",
    source:
      'package a\nfun Route.f(m: MutableMap<String, Any>?, other: MutableMap<String, Any>, bit: MutableMap<String, Any>) {\n  get("/") {\n    call.respondTemplate("a", buildMap(4) { put("a", 1) })\n    call.respondTemplate("b", m?.apply { put("b", 1) })\n    call.respondTemplate("c", buildMap { put("c", 1); other.put("x", 2) })\n    call.respondTemplate("d", mutableMapOf<String, Any>().apply { this.put("d", 1) })\n    call.respondTemplate("e", buildMap { putAll(mapOf("e" to 1)) })\n    call.respondTemplate("f", mutableMapOf<String, Any>().also { bit.put("y", 1); it.put("f", 1) })\n    call.respondTemplate("g", mutableMapOf<String, Any>().also { it.putAll(mapOf("g" to 1)) })\n    call.respondTemplate("h", buildMap { put("h", 1) })\n    with(other) { put("z", 1) }\n    call.respondTemplate("i", mapOf(kotlin.Pair("i", 1)))\n    call.respondTemplate("j", mapOf(Pair("j", 1).copy()))\n  }\n}',
    views: {
      a: ["a:Integer"],
      b: ["b:Integer"],
      c: ["c:Integer"],
      d: ["d:Integer"],
      e: ["e:Integer"],
      f: ["f:Integer"],
      g: ["g:Integer"],
      h: ["h:Integer"],
      i: ["i:Integer"],
      j: [],
    },
  },
  {
    name: "a block on another map after a buildMap doesn't add to it",
    source:
      'package a\nfun Route.f(other: MutableMap<String, Any>) {\n  get("/") {\n    call.respondTemplate("h", buildMap { put("h", 1) })\n    other.apply { this["z"] = 1 }\n  }\n}',
    views: { h: ["h:Integer"] },
  },
  {
    name: "the depth limit through buildMap locals and putAll of a local chain",
    source:
      'package a\nfun Route.f() {\n  get("/") {\n    val d = buildMap { put("x", 1) }\n    val c = d\n    val b = c\n    call.respondTemplate("v", b)\n    val d2 = mapOf("y" to 1)\n    val c2 = d2\n    call.respondTemplate("w", buildMap { putAll(c2) })\n  }\n}',
    views: { v: [], w: [] },
  },
  {
    // Receiver-less calls count only for the model's own methods, and only as whole names.
    name: "Kotlin calls without a receiver",
    source:
      'package a\n@Controller\nclass K {\n  @GetMapping("/a") fun a(model: Model): String {\n    val m = buildMap { put("x", 1) }\n    model.\n      addAttribute("dot", 1)\n    return "a"\n  }\n  @GetMapping("/b") fun b(): String {addAttribute("idx", 1); return "b"}\n  @GetMapping("/c") fun c(): String { preaddAttribute("pre", 1); return "c" }\n  fun addAttribute(k: String, v: Any) {}\n  fun preaddAttribute(k: String, v: Any) {}\n}',
    views: { a: ["dot:Integer"], b: ["idx:Integer"], c: [] },
  },
  {
    name: "puts in control flow inside buildMap and apply, but not in lambdas",
    source: route(
      '    call.respondTemplate("v", buildMap {\n      put("a", 1)\n      if (c) { put("x", 1) } else { put("y", 2) }\n      when (k) { 1 -> { put("w", 1) } else -> put("e", 1) }\n      for (s in l) { this["f"] = s }\n      l.forEach { put("z", it) }\n      run { put("r", 1) }\n    })\n    call.respondTemplate("u", mutableMapOf<String, Any>().apply { try { put("t", 1) } catch (e: Exception) { put("c", 1) } })',
    ),
    views: {
      v: ["a:Integer", "x:Integer", "y:Integer", "w:Integer", "e:Integer", "f"],
      u: ["t:Integer", "c:Integer"],
    },
  },
  {
    name: "block edge cases: nested puts, indexing, another receiver, and more map builders",
    source:
      'package a\nfun Route.f(other: MutableMap<String, Any>, arr: IntArray) {\n  get("/") {\n    val d = mutableMapOf<String, Any>().apply { put("x", 1) }\n    val c = d\n    val b = c\n    call.respondTemplate("v", b)\n    call.respondTemplate("w", buildMap { put("a", 1); println(put("p", 2)) })\n    call.respondTemplate("u", buildMap { val v = arr[0]; put("q", 1) })\n    call.respondTemplate("t", buildMap<String, Any?> { this["k"] = put("r", 2) })\n    call.respondTemplate("s", buildMap<String, Any?> { put("m", put("n", 1)) })\n    with(other) { call.respondTemplate("o", mutableMapOf<String, Any>().also { put("y", 1); it.put("z", 1) }) }\n    call.respondTemplate("h", hashMapOf("h" to 1))\n    call.respondTemplate("j", sortedMapOf("j" to 1))\n    call.respondTemplate("l", java.util.Map.of("l", 1))\n  }\n}',
    views: {
      v: [],
      w: ["a:Integer"],
      u: ["q:Integer"],
      t: ["k:Object"],
      s: ["m:Object"],
      o: ["z:Integer"],
      h: ["h:Integer"],
      j: ["j:Integer"],
      l: ["l:Integer"],
    },
  },
  {
    name: "Collections.singletonMap from Kotlin",
    source:
      'package a\nfun Route.f() {\n  get("/") { call.respondTemplate("v", Collections.singletonMap("a", 1)) }\n}',
    views: { v: ["a:Integer"] },
  },
  {
    // The first declaration of a name counts, even when a later one is the one in scope: a
    // known limit, as telling scopes apart would need more than a pattern.
    name: "a local declared on one line with a semicolon, and one declared again later",
    source:
      'package a\n@Controller\nclass K {\n  @GetMapping("/a") fun a(model: Model, c: Boolean): String {\n    val u: User; u = User()\n    model.addAttribute("u", u)\n    if (c) { val w: Account }\n    val w = User()\n    model.addAttribute("w", w)\n    return "a"\n  }\n}\nclass User\nclass Account',
    views: { a: ["u:User", "w:Account"] },
  },
  {
    // The first declaration counts; one in a closed block or a lambda doesn't replace it.
    name: "a name declared again in a closed block or a lambda",
    source:
      'package a\n@Controller\nclass K {\n  @GetMapping("/a") fun a(model: Model, c: Boolean): String {\n    val u = User()\n    if (c) { val u = Order() }\n    listOf(1).forEach { val u = Order() }\n    model["a"] = u\n    return "a"\n  }\n}\nclass User\nclass Order',
    views: { a: ["a:User"] },
  },
  {
    // In Kotlin a `->` before a block is a branch only inside a `when`.
    name: "a when branch's block is read, a lambda's arrow isn't a branch",
    source: route(
      '    call.respondTemplate("v", buildMap { when (k) { 1 -> { put("w", 1) } }; val f = { x: Int -> { put("z", x) } } })',
    ),
    views: { v: ["w:Integer"] },
  },
  {
    name: "while, do, a subjectless when and synchronized blocks are read",
    source: route(
      [
        '    call.respondTemplate("a", buildMap { var i = 0; while (i < 1) { put("w", 1); i++ } })',
        '    call.respondTemplate("b", buildMap { do { put("d", 1) } while (false) })',
        '    call.respondTemplate("c", buildMap { when { c -> { put("n", 1) } } })',
        '    call.respondTemplate("d", buildMap { synchronized(lock) { put("s", 1) } })',
      ].join("\n"),
    ),
    views: { a: ["w:Integer"], b: ["d:Integer"], c: ["n:Integer"], d: ["s:Integer"] },
  },
  {
    // A generic call's `>` before its lambda is no control flow.
    name: "a generic call's lambda isn't read",
    source: route(
      '    call.respondTemplate("v", buildMap { run<Unit> { put("o", 1) }; put("p", 1) })',
    ),
    views: { v: ["p:Integer"] },
  },
  {
    name: "for loop variables, with and without a type, on one line or across lines",
    source:
      'package a\n@Controller\nclass K {\n  @GetMapping("/a") fun a(model: Model, users: List<User>, books: List<Book>): String {\n    for (u in users) { model.addAttribute("a", u) }\n    for (b: Book in\n        books) {\n      model.addAttribute("b", b)\n    }\n    for ((i, x) in users.withIndex()) model.addAttribute("c", x)\n    val y = Book()\n    for (y in users) model.addAttribute("d", y)\n    return "a"\n  }\n}\nclass Book',
    // As everywhere, the first declaration of a name counts, here `val y` before the loop's.
    views: { a: ["a:User", "b:Book", "c:Object", "d:Book"] },
  },
  {
    // A `when` branch that is a call with a lambda isn't a block of the map's own.
    name: "a when branch calling run with a lambda",
    source:
      'package a\nfun Route.f(k: Int) {\n  get("/") { call.respondTemplate("v", buildMap { when (k) { 1 -> run<Unit> { put("x", 1) }; else -> { put("e", 1) } } }) }\n}',
    views: { v: ["e:Integer"] },
  },
  {
    // In Kotlin a `{` where a statement starts is a lambda, which doesn't run.
    name: "a lambda standing alone in a buildMap isn't read",
    source: route('    call.respondTemplate("v", buildMap { put("a", 1); { put("z", 1) } })'),
    views: { v: ["a:Integer"] },
  },
  {
    name: "a function type, a loop before a later declaration, and a nullable loop type",
    source:
      'package a\n@Controller\nclass K {\n  @GetMapping("/a") fun a(model: Model, users: List<User>, accounts: List<Account?>): String {\n    val f: (Int) -> Int = { it }\n    model.addAttribute("f", f)\n    for (u in users) { model.addAttribute("u", u) }\n    val u = Account()\n    for (n: Account? in accounts) { model.addAttribute("n", n) }\n    return "a"\n  }\n}\nclass Account',
    views: { a: ["f:(Int) -> Int", "u:User", "n:Account"] },
  },
]

function check({ source, views }: Case, kotlin: boolean) {
  const file = kotlin ? parseKotlin(source, "/K.kt") : parseJava(source, "/C.java")
  const model = new JavaModel([file])
  for (const view of model.viewNames()) expect(Object.keys(views)).toContain(view)
  for (const [view, expected] of Object.entries(views)) {
    const attributes = model.attributesForView(view)
    expect(
      attributes.map((a, i) => (expected[i]?.includes(":") ? `${a.name}:${a.type.raw}` : a.name)),
    ).toEqual(expected)
    for (const a of attributes) {
      // A name Spring derives from a type leads to the method it comes from; any other to its key.
      if (source.startsWith(`${a.methodName}(`, a.offset)) continue
      // A text block's name has no quote right before it: it starts the block's first line.
      const textBlock = /"""[ \t\f]*(?:\r\n|\r|\n)[ \t\f]*$/.test(source.slice(0, a.offset))
      if (textBlock && source.startsWith(a.name.split("\n")[0], a.offset)) continue
      expect(source.slice(a.offset - 1, a.offset + a.name.length + 1)).toBe(`"${a.name}"`)
    }
  }
}

describe("attribute forms, case by case", () => {
  for (const c of JAVA) test(`Java: ${c.name}`, () => check(c, false))
  for (const c of KOTLIN) test(`Kotlin: ${c.name}`, () => check(c, true))
})

describe("global attributes", () => {
  test("a @ControllerAdvice method that adds a name twice lists it once, with the first type", () => {
    const source =
      'package a;\n@ControllerAdvice\nclass G {\n  @ModelAttribute void common(Model model) {\n    model.addAttribute("a", 1);\n    model.addAttribute("a", "s");\n  }\n}'
    const model = new JavaModel([parseJava(source, "/G.java")])
    expect(model.allGlobalAttributes().map((a) => `${a.name}:${a.type.raw}`)).toEqual(["a:Integer"])
  })
})

describe("lone CR line breaks", () => {
  // A file saved with old Mac line breaks: each statement still ends at its line.
  const sources: [string, boolean][] = [
    [
      'package a\n@Controller\nclass K {\n  @GetMapping("/v") fun v(model: Model): String {\n    val v0: Item = Item()\n    model[ "qa" ] = v0\n    val m = mutableMapOf<String, Any>()\n    m["b"] = v0\n    model.addAllAttributes(m)\n    return "v"\n  }\n}',
      true,
    ],
    [
      'package a;\n@Controller\nclass C {\n  @GetMapping("/v") String v(Model model) {\n    Item v0 = new Item();\n    model.addAttribute("qa", v0);\n    Map<String, Object> m = new HashMap<>();\n    m.put("b", v0);\n    model.addAllAttributes(m);\n    return "v";\n  }\n}',
      false,
    ],
  ]
  for (const [source, kotlin] of sources)
    test(`${kotlin ? "Kotlin" : "Java"}: the same attributes and types as with \\n`, () => {
      const cr = source.replaceAll("\n", "\r")
      const parse = kotlin ? parseKotlin : parseJava
      const typed = (text: string) =>
        new JavaModel([parse(text, kotlin ? "/K.kt" : "/C.java")])
          .attributesForView("v")
          .map((a) => `${a.name}:${a.type.raw}@${a.offset}`)
      expect(typed(source).map((t) => t.split("@")[0])).toEqual(["qa:Item", "b:Item"])
      // A \r takes the place of each \n, so the offsets stay the same too.
      expect(typed(cr)).toEqual(typed(source))
    })
})

describe("Kotlin locals declared before they are set", () => {
  const sources = [
    'package a\nfun Route.f() {\n  get("/") {\n    val m: Map<String, Any>\n    val k = 0\n    m = mapOf("a" to 1)\n    call.respondTemplate("v", m)\n  }\n}',
    'package a\n@Controller\nclass K {\n  @GetMapping("/v") fun v(model: Model): String {\n    val u: User\n    u = User()\n    model.addAttribute("u", u)\n    return "v"\n  }\n}',
  ]
  for (const [ending, eol] of [
    ["LF", "\n"],
    ["CRLF", "\r\n"],
    ["CR", "\r"],
  ])
    test(`a local's declared type counts, with ${ending} line breaks`, () => {
      const typed = (text: string) =>
        new JavaModel([parseKotlin(text.replaceAll("\n", eol), "/K.kt")])
          .attributesForView("v")
          .map((a) => `${a.name}:${a.type.raw}`)
      expect(typed(sources[0])).toEqual(["a:Integer"])
      expect(typed(sources[1])).toEqual(["u:User"])
      // Declared nullable: the line's end, not the next line, ends the type.
      expect(typed(sources[1].replace("val u: User", "val u: User?"))).toEqual(["u:User"])
      // An initializer may start on the next line with its `=`; the type comes from it.
      const later = `${sources[1].replace("val u: User\n    u = User()", "val u\n      = User()")}\nclass User`
      expect(later).toContain("val u\n      = User()")
      expect(typed(later)).toEqual(["u:User"])
    })
})
