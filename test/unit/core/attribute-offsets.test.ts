import { describe, expect, test } from "bun:test"
import { JavaModel, parseJava, parseKotlin } from "../../../src/core"

// Go to definition on a template attribute lands on the offset the model gives it. It should be
// the attribute's own key, not the call the key is passed to.

/** The source text at each attribute's offset, as long as its name and one more on each side. */
function at(model: JavaModel, text: string, view: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const a of model.attributesForView(view))
    out[a.name] = text.slice(a.offset - 1, a.offset + a.name.length + 1)
  return out
}

describe("attribute offsets point at the attribute's key", () => {
  const java = [
    "package a;",
    "@Controller",
    "class C {",
    '  @GetMapping("/a") String a(Model model) {',
    '    model.addAttribute("user", new User());',
    '    return "a";',
    "  }",
    '  @GetMapping("/b") ModelAndView b() { return new ModelAndView("b", "order", new Order()); }',
    '  @GetMapping("/c") ModelAndView c() { return new ModelAndView("c", Map.of("x", 1, "y", "s")); }',
    '  @GetMapping("/d") ModelAndView d() {',
    "    Map<String, Object> m = new HashMap<>();",
    '    m.put("z", 2);',
    '    return new ModelAndView("d", m);',
    "  }",
    '  @GetMapping("/e") String e(@ModelAttribute("signup") Form form) { return "e"; }',
    '  void f(Context ctx) { ctx.render("f", Map.of("page", 1)); }',
    "}",
  ].join("\n")
  const javaModel = new JavaModel([parseJava(java, "/C.java")])

  test("Java: addAttribute, ModelAndView, Map.of, put and render", () => {
    expect(at(javaModel, java, "a")).toEqual({ user: '"user"' })
    expect(at(javaModel, java, "b")).toEqual({ order: '"order"' })
    expect(at(javaModel, java, "c")).toEqual({ x: '"x"', y: '"y"' })
    expect(at(javaModel, java, "d")).toEqual({ z: '"z"' })
    expect(at(javaModel, java, "f")).toEqual({ page: '"page"' })
  })

  test("Java: a name given in @ModelAttribute points inside its quotes", () => {
    expect(at(javaModel, java, "e")).toEqual({ signup: '"signup"' })
  })

  test("a name Spring derives points at the method or parameter it comes from", () => {
    const java = [
      "package a;",
      "@Controller",
      "class C {",
      "  @ModelAttribute public List<Category> categoryNav() { return null; }",
      '  @ModelAttribute("categories") public List<Category> categories() { return null; }',
      '  @GetMapping("/e") String e(@ModelAttribute Form form) { return "e"; }',
      "}",
    ].join("\n")
    const model = new JavaModel([parseJava(java, "/C.java")])
    const where = (text: string, m: JavaModel, view: string) =>
      Object.fromEntries(
        m.attributesForView(view).map((a) => [a.name, text.slice(a.offset - 1, a.offset + 8)]),
      )
    expect(where(java, model, "e")).toEqual({
      categoryList: " category",
      categories: '"categori',
      form: " form) { ",
    })
    const kotlin = [
      "package a",
      "@Controller",
      "class K {",
      "  @ModelAttribute fun library(): Branch = Branch()",
      '  @ModelAttribute(name = "librarian") fun librarian(): Member = Member()',
      '  @GetMapping("/c") fun c(@ModelAttribute form: SignupForm) = "kc"',
      "}",
    ].join("\n")
    expect(where(kotlin, new JavaModel([parseKotlin(kotlin, "/K.kt")]), "kc")).toEqual({
      branch: " library(",
      librarian: '"libraria',
      signupForm: " form: Si",
    })
  })

  test("Java: a record component points at its own name", () => {
    const text = "package a;\npublic record Address(String street, int number) {}"
    const model = new JavaModel([parseJava(text, "/Address.java")])
    const props = model.propertiesOf("Address")
    expect(props.map((p) => `${p.name}:${text.slice(p.offset, p.offset + p.name.length)}`)).toEqual(
      ["street:street", "number:number"],
    )
  })

  const kotlin = [
    "package a",
    "@Controller",
    "class K {",
    '  @GetMapping("/a") fun a(model: Model): String {',
    '    model["user"] = User()',
    '    return "ka"',
    "  }",
    '  @GetMapping("/b") fun b() = ModelAndView(',
    '    "kb",',
    '    mapOf("order" to Order(), "n" to 1),',
    "  )",
    '  @GetMapping("/c") fun c(@ModelAttribute("signup") form: SignupForm) = "kc"',
    '  @GetMapping("/d") fun d(): ModelAndView {',
    '    val m = mutableMapOf("x" to 1)',
    '    m["y"] = 2',
    '    return ModelAndView("kd", m)',
    "  }",
    "}",
    "fun Application.routes() {",
    "  routing {",
    '    get("/") { call.respond(PebbleContent("index.peb", mapOf("me" to user))) }',
    '    get("/h") { call.respondTemplate("help.peb", mapOf("topic" to "start")) }',
    "  }",
    "}",
  ].join("\n")
  const kotlinModel = new JavaModel([parseKotlin(kotlin, "/K.kt")])

  test("Kotlin: index assignment, ModelAndView with mapOf and a local map", () => {
    expect(at(kotlinModel, kotlin, "ka")).toEqual({ user: '"user"' })
    expect(at(kotlinModel, kotlin, "kb")).toEqual({ order: '"order"', n: '"n"' })
    expect(at(kotlinModel, kotlin, "kd")).toEqual({ x: '"x"', y: '"y"' })
  })

  test("Kotlin: a local map keeps its offsets in a file with CRLF line breaks", () => {
    const crlf = kotlin.replaceAll("\n", "\r\n")
    const model = new JavaModel([parseKotlin(crlf, "/K.kt")])
    expect(at(model, crlf, "kd")).toEqual({ x: '"x"', y: '"y"' })
  })

  test("Kotlin: a backticked parameter name points inside the backticks", () => {
    const text =
      'package a\n@Controller\nclass K {\n  @GetMapping("/c") fun c(@ModelAttribute `form`: SignupForm) = "kc"\n}'
    const [form] = new JavaModel([parseKotlin(text, "/K.kt")]).attributesForView("kc")
    expect(form.name).toBe("signupForm")
    expect(text.slice(form.offset - 1, form.offset + 5)).toBe("`form`")
  })

  test("Java: a parameter without a name, while it is typed, points at its start", () => {
    const text =
      'package a;\n@Controller\nclass C {\n  @GetMapping("/e") String e(@ModelAttribute Form) { return "e"; }\n}'
    const [form] = new JavaModel([parseJava(text, "/C.java")]).attributesForView("e")
    expect(text.startsWith("@ModelAttribute Form)", form.offset)).toBe(true)
  })

  test("Kotlin: a name given in @ModelAttribute points inside its quotes", () => {
    expect(at(kotlinModel, kotlin, "kc")).toEqual({ signup: '"signup"' })
  })

  test("Kotlin: Ktor's PebbleContent and respondTemplate", () => {
    expect(at(kotlinModel, kotlin, "index.peb")).toEqual({ me: '"me"' })
    expect(at(kotlinModel, kotlin, "help.peb")).toEqual({ topic: '"topic"' })
  })
  test("Java: keys after comments, in Map.<K, V>of, Map.ofEntries and addAllAttributes", () => {
    const text = [
      "package a;",
      "@Controller",
      "class C {",
      '  @GetMapping("/a") String a(Model model) {',
      '    model.addAttribute(// the user\n        "user", new User());',
      '    model.addAllAttributes(Map.of(/* x */ "x", 1, "t", "a, b"));',
      '    Map<String, Object> m = Map.<String, Object>of("y", 2);',
      "    model.mergeAttributes(m);",
      '    model.addAllAttributes(Map.ofEntries(Map.entry(/* z */ "z", 3)));',
      '    return "a";',
      "  }",
      '  @GetMapping("/b") String b(@ModelAttribute(name = "signup") Form form) { return "b"; }',
      "}",
    ].join("\n")
    const model = new JavaModel([parseJava(text, "/C.java")])
    expect(at(model, text, "a")).toEqual({
      user: '"user"',
      x: '"x"',
      t: '"t"',
      y: '"y"',
      z: '"z"',
    })
    expect(at(model, text, "b")).toEqual({ signup: '"signup"' })
  })

  test("Kotlin: keys after comments, in addAllAttributes and Ktor's named arguments", () => {
    const text = [
      "package a",
      "@Controller",
      "class K {",
      '  @GetMapping("/a") fun a(model: Model): String {',
      '    model.addAllAttributes(mapOf(/* x */ "x" to 1, // y',
      '      "y" to "a, b"))',
      '    val m = mapOf<String, List<Int>>("z" to listOf())',
      "    model.mergeAttributes(m)",
      '    return "ka"',
      "  }",
      "}",
      "fun Application.routes() {",
      '  routing { get("/") { call.respond(PebbleContent(model = mapOf("me" to 1), template = "i.peb")) } }',
      "}",
    ].join("\n")
    const model = new JavaModel([parseKotlin(text, "/K.kt")])
    expect(at(model, text, "ka")).toEqual({ x: '"x"', y: '"y"', z: '"z"' })
    expect(at(model, text, "i.peb")).toEqual({ me: '"me"' })
  })
})
