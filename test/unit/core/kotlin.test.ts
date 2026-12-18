import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { type JavaFile, JavaModel, parseJava, parseKotlin } from "../../../src/core"
import { tokenizeKotlin } from "../../../src/core/java/kotlin-tokens"

function loadAll(dir: string, out: JavaFile[] = []): JavaFile[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) loadAll(full, out)
    else if (entry.endsWith(".kt")) out.push(parseKotlin(readFileSync(full, "utf8"), full))
    else if (entry.endsWith(".java")) out.push(parseJava(readFileSync(full, "utf8"), full))
  }
  return out
}
const files = loadAll(join(import.meta.dir, "..", "fixtures", "kotlin"))
const model = new JavaModel(files)
const cls = (name: string) => files.flatMap((f) => f.classes).find((c) => c.name === name)

describe("kotlin parser", () => {
  test("classes, data classes, properties and functions", () => {
    const product = cls("Product")
    expect(product?.modifiers).toContain("data")
    expect(product?.fields.map((f) => `${f.modifiers[0]} ${f.name}:${f.type.name}`)).toEqual([
      "public id:Long",
      "public name:String",
      "public price:Double",
      "private secret:String",
      "public displayName:String",
    ])
    expect(product?.methods.map((m) => `${m.name}:${m.returnType.name}`)).toEqual([
      "discounted:Double",
      "internalOnly:Object",
    ])
    expect(product?.methods[1].modifiers).toContain("private")
    const cart = cls("Cart")
    expect(cart?.fields.map((f) => `${f.name}:${f.type.raw}`)).toEqual([
      "owner:Customer",
      "items:List<Product>",
      "mutableThing:Int",
      "total:Double",
    ])
    expect(cart?.methods[0]).toMatchObject({ name: "isEmpty", returnType: { name: "Boolean" } })
    expect(cls("Customer")?.fields[0].type.name).toBe("String")
    expect(cls("Config")?.fields[0]).toMatchObject({ name: "version", type: { name: "String" } })
    const controller = cls("ShopController")
    expect(controller?.annotations[0].name).toBe("Controller")
    expect(
      controller?.methods.map(
        (m) =>
          `${m.name}(${m.params.map((p) => `${p.name}:${p.type.name}`).join(",")}):${m.returnType.name}`,
      ),
    ).toEqual(["shop(model:Model):String", "item(id:Long):ModelAndView"])
    expect(controller?.methods[0].annotations.map((a) => `${a.name}=${a.value}`)).toEqual([
      "GetMapping=/shop",
    ])
  })
  test("top-level functions and their bodies", () => {
    const routes = files.find((f) => f.filePath.endsWith("Routes.kt"))
    expect(routes?.topLevelFunctions?.map((f) => f.name)).toEqual(["configureRouting"])
    expect(routes?.topLevelFunctions?.[0].body).toContain('PebbleContent("products/list.peb"')
    expect(
      routes?.topLevelFunctions?.[0].annotations.find((a) => a.name === "Receiver")?.value,
    ).toBe("Application")
  })
})

describe("kotlin model", () => {
  test("properties from kotlin classes", () => {
    const names = (t: string) => model.propertiesOf(t).map((p) => `${p.name}:${p.type.name}`)
    expect(names("Product")).toEqual([
      "id:Long",
      "name:String",
      "price:Double",
      "displayName:String",
      "discounted:Double",
    ])
    expect(names("Cart").sort()).toEqual([
      "empty:Boolean",
      "items:List",
      "owner:Customer",
      "total:Double",
    ])
  })
  test("ktor routes render templates with typed attributes", () => {
    expect(model.viewNames().sort()).toEqual([
      "products/detail.peb",
      "products/list.peb",
      "shop/index",
      "shop/item",
    ])
    expect(
      model.attributesForView("products/list.peb").map((a) => `${a.name}:${a.type.raw}`),
    ).toEqual(["products:List<Product>", "title:String"])
    expect(
      model.attributesForView("products/detail.peb").map((a) => `${a.name}:${a.type.raw}`),
    ).toEqual(["product:Product", "cart:Cart"])
  })
  test("spring in kotlin: index assignment, addAttribute and ModelAndView maps", () => {
    expect(model.attributesForView("shop/index").map((a) => `${a.name}:${a.type.raw}`)).toEqual([
      "products:List<Product>",
      "cart:Cart",
    ])
    expect(model.attributesForView("shop/item").map((a) => `${a.name}:${a.type.raw}`)).toEqual([
      "product:Product",
    ])
  })
  test("kotlin pebble extensions", () => {
    expect(model.extensions.map((e) => `${e.kind}:${e.name}(${e.params})@${e.className}`)).toEqual([
      "filter:price(currency)@PriceFilter",
    ])
  })
})

describe("javalin and plain pebble", () => {
  const app = parseJava(
    readFileSync(join(import.meta.dir, "..", "fixtures", "javalin", "App.java"), "utf8"),
    "/x/App.java",
  )
  const m = new JavaModel([app, ...files])
  test("ctx.render with Map.of and getTemplate + evaluate", () => {
    expect(m.attributesForView("hello.peb").map((a) => `${a.name}:${a.type.raw}`)).toEqual([
      "greeting:String",
      "count:Integer",
    ])
    expect(m.attributesForView("emails/welcome").map((a) => `${a.name}:${a.type.raw}`)).toEqual([
      "customer:Customer",
    ])
  })
})

describe("kotlin parser regressions", () => {
  const parse = (text: string) => parseKotlin(text, "/X.kt")
  const fieldsOf = (text: string, cls = 0) =>
    parse(text).classes[cls]?.fields.map((f) => `${f.name}:${f.type.raw}`)

  test("a string template with quotes or braces doesn't hide the members after it", () => {
    const text = [
      "class Shop {",
      '    val greeting = "Hi ${user["name"]}, you have ${if (n > 1) "}" else "{"} items"',
      "    val count: Int = 1",
      '    fun title(): String = "${"\\""}"',
      "    val total: Double = 0.0",
      "}",
    ].join("\n")
    expect(fieldsOf(text)).toEqual(["greeting:String", "count:Int", "total:Double"])
    expect(parse(text).classes[0].methods.map((m) => `${m.name}:${m.returnType.name}`)).toEqual([
      "title:String",
    ])
  })

  test("braces inside a template are counted, so a quote after them stays in the template", () => {
    const text = [
      "class A {",
      '    val s = "${list.map { it }.joinToString("}")}"',
      '    val r = """a ${"""}"""} b"""',
      "    val b = 1",
      "}",
    ].join("\n")
    expect(fieldsOf(text)).toEqual(["s:String", "r:String", "b:Int"])
  })

  test("a nullable extension property is no field, and a where clause keeps the body", () => {
    const text = [
      "class A {",
      "    val String?.x: Int get() = 1",
      "    val f: suspend String.() -> Unit = {}",
      "    fun <T> g(x: T): T where T : Any = x",
      "}",
    ].join("\n")
    const cls = parse(text).classes[0]
    expect(cls.fields.map((f) => `${f.name}:${f.type.raw}`)).toEqual([
      "f:suspend String.() -> Unit",
    ])
    expect(cls.methods[0]).toMatchObject({ name: "g", body: "return x" })
  })

  test("a template may span lines while a bracket in it is open", () => {
    const text = [
      "class F {",
      '    fun msg(a: Int) = "value: ${format(',
      "        a,",
      '    )}"',
      '    fun users() = log.info("Users: ${users.joinToString {',
      "        it.name",
      '    }}")',
      '    fun next(): String = "next"',
      "    val after = 1",
      "}",
    ].join("\n")
    const cls = parse(text).classes[0]
    expect(cls.methods.map((m) => m.name)).toEqual(["msg", "users", "next"])
    expect(cls.fields.map((f) => f.name)).toEqual(["after"])
    expect(parse(text).topLevelFunctions).toEqual([])
  })

  test("a template over several lines in a raw string may hold another raw string", () => {
    const text = 'class A {\n    val r = """${\n"""}"""\n}"""\n    val b = 1\n}'
    expect(fieldsOf(text)).toEqual(["r:String", "b:Int"])
  })

  test("a template left open while typing hides nothing after its line", () => {
    const text = 'class A {\n  val s = "${f(\n  val b = 1\n  val c = 2\n  fun g() {}\n}'
    const cls = parse(text).classes[0]
    expect(cls.fields.map((f) => f.name)).toEqual(["s", "b", "c"])
    expect(cls.methods.map((m) => m.name)).toEqual(["g"])
  })

  test("a half-typed template without a bracket hides nothing after its line", () => {
    // Saved while typing, as with autosave: the template reads on to the next `}`, but the
    // string doesn't close on that line, so it ends at the template's first line break.
    for (const typing of ['"x ${user.', '"x ${user', '"${', '"a ${b} c ${d.']) {
      // With and without a line break at the end of the file: the string then runs into a
      // break or into the end of the text after the template's `}`.
      for (const end of ["", "\n"]) {
        const text = `class A {\n  val a = ${typing}\n  val b = 1\n  fun after() {}\n}${end}`
        const cls = parse(text).classes[0]
        expect(cls.fields.map((f) => f.name)).toEqual(["a", "b"])
        expect(cls.methods.map((m) => m.name)).toEqual(["after"])
      }
    }
  })

  test("a string ends at its own first break when a template nested further on fails", () => {
    // The outer template reads on until the nested one fails; the outer string still ends
    // at its own first line break, so the declarations in between are read.
    for (const end of ["}", "  fun g() {}\n}\n", ""]) {
      const text = `class A {\n  val a = "x \${ y\n  val c = 1\n  val d = "\${ f(\n${end}`
      const cls = parse(text).classes[0]
      expect(cls.fields.map((f) => f.name)).toEqual(["a", "c", "d"])
      expect(cls.methods.map((m) => m.name)).toEqual(end.includes("fun g") ? ["g"] : [])
    }
  })

  test("a template nested further on that breaks the bracket rule doesn't let the outer one read on", () => {
    // The nested `}` comes while its `(` is open, so the nested string ends at its line. The
    // outer template must cut at its own first break too, not take that `}` as its close.
    const text = 'class A {\n  val a = "x ${ y\n  val b = "${ f(\n  }"\n  val c = 1\n}\n'
    expect(parse(text).classes[0].fields.map((f) => f.name)).toEqual(["a", "b"])
    expect(tokenizeKotlin(' "${//\n"x ${[\n}["""').map((t) => t.value)).toEqual([
      '"${',
      '"x ${[',
      "}",
      "[",
      '"""',
    ])
  })

  test("a half-typed template ends its string before a comment that holds the line break", () => {
    // The rest of the comment stays a comment and invents no field `c`. The `}` after it then
    // closes the class, as it would for any stray brace.
    const text = 'class A {\n  val a = "${ x /*\n  val c = 1 */ }\n  val b = 3\n}'
    expect(fieldsOf(text)).toEqual(["a:String"])
  })

  test("a half-typed template leaves valid templates over lines further down alone", () => {
    for (const typing of ['"${x.', '"${f(']) {
      const text = `class A {\n  val h = ${typing}\n}\nclass B {\n  val c = "\${\n    1\n  }"\n  val d = 2\n  fun g() {}\n}`
      const b = parse(text).classes.find((c) => c.name === "B")
      expect(b?.fields.map((f) => f.name)).toEqual(["c", "d"])
      expect(b?.methods.map((m) => m.name)).toEqual(["g"])
    }
  })

  test("a template that closes on a later line ends its string on that line", () => {
    const text = 'class A {\n  val a = "n: ${\n    size\n  } items"\n  val b = 1\n}'
    expect(fieldsOf(text)).toEqual(["a:String", "b:Int"])
  })

  test("a lambda inside a call that spans lines stays in its template", () => {
    const text =
      'class A {\n  fun msg() = "names: ${format(\n      users.map { it.name },\n    )}"\n  val b = 1\n}'
    const cls = parse(text).classes[0]
    expect(cls.methods.map((m) => m.name)).toEqual(["msg"])
    expect(cls.fields.map((f) => f.name)).toEqual(["b"])
  })

  test("a brace inside an open call on the same line closes the template", () => {
    const text = 'class B {\n  val s = "${f(}"\n  val t = 2\n  val u = 0L\n}'
    expect(fieldsOf(text)).toEqual(["s:String", "t:Int", "u:Long"])
  })

  test("a declaration word or @ in the middle of a line doesn't end the expression", () => {
    const text = [
      "class A {",
      "    fun f(c: Boolean, value: Int) = if (c) value else 0",
      "    val x = this@A.toString()",
      "    fun h() = x++",
      "    fun g() = 1",
      "}",
    ].join("\n")
    const cls = parse(text).classes[0]
    expect(cls.methods.map((m) => `${m.name}:${m.body}`)).toEqual([
      "f:return if (c) value else 0",
      "h:return x++",
      "g:return 1",
    ])
    expect(cls.fields[0].initializer).toBe("this@A.toString()")
  })

  test("a template over several lines may hold no bracket, a lambda or a string", () => {
    for (const template of [
      '"n: ${\n      listOf(1).size\n    }"',
      '"n: ${\n      listOf(1).joinToString { it.toString() }\n    }"',
      '"n: ${\n      mapOf("k" to 1).size\n    }"',
    ]) {
      const file = parse(
        `class K {\n  fun a() {\n    val label = ${template}\n  }\n  fun b() = 1\n  val c = 2\n}`,
      )
      expect(file.classes[0].methods.map((m) => m.name)).toEqual(["a", "b"])
      expect(file.classes[0].fields.map((f) => f.name)).toEqual(["c"])
      expect(file.topLevelFunctions).toEqual([])
    }
  })

  test("context receivers and lines that go on after an operator", () => {
    const text = [
      "class A {",
      "    val x = 1",
      "    context(Logger) fun log() {}",
      "    fun a() = compute(x) +",
      "        value",
      "    fun b() = 1",
      "}",
    ].join("\n")
    const cls = parse(text).classes[0]
    expect(cls.fields.map((f) => `${f.name}:${f.type.name}:${f.initializer}`)).toEqual(["x:Int:1"])
    expect(cls.methods.map((m) => m.name)).toEqual(["log", "a", "b"])
    expect(cls.methods[1].body).toBe("return compute(x) +\n        value")
    expect(cls.methods[2].modifiers).toEqual([])
  })

  test("a nested block comment doesn't end at its first */", () => {
    const text = "class A {\n    /* outer /* inner */ val hidden = 1 */\n    val shown = 2\n}"
    expect(fieldsOf(text)).toEqual(["shown:Int"])
  })

  test("a raw string with braces and quotes is one value", () => {
    const text =
      'class A {\n    val sql = """\n        { "a": "}" }\n    """\n    val after = true\n}'
    expect(fieldsOf(text)).toEqual(["sql:String", "after:Boolean"])
  })

  test("an expression body keeps offsets into the file", () => {
    const text =
      'class C {\n    fun item(id: Long) = ModelAndView("shop/item", mapOf("product" to id))\n}'
    const m = parse(text).classes[0].methods[0]
    const index = m.body.indexOf("ModelAndView")
    expect(text.slice(m.bodyOffset + index, m.bodyOffset + index + 12)).toBe("ModelAndView")
  })

  test("a class delegating to an object keeps its body", () => {
    const text = "class A : Filter by delegate {\n    val inside = 1\n}"
    expect(parse(text).classes[0].interfaces.map((t) => t.name)).toEqual(["Filter"])
    expect(fieldsOf(text)).toEqual(["inside:Int"])
  })

  test("properties: delegates, accessors on the next line, and multi-line initializers", () => {
    const text = [
      "class A {",
      "    val lazyValue: String by lazy {",
      '        "x"',
      "    }",
      "    var counter = 0",
      "        private set",
      "    val total = items",
      "        .map { it.price }",
      "        .sum()",
      "    val String.extension: Int get() = length",
      "    lateinit var late: Item",
      "}",
    ].join("\n")
    expect(fieldsOf(text)).toEqual(["lazyValue:String", "counter:Int", "total:Object", "late:Item"])
    expect(parse(text).classes[0].fields[2].initializer).toBe(
      "items\n        .map { it.price }\n        .sum()",
    )
  })

  test("supertypes: the one called with a constructor is the superclass", () => {
    const cls = parse("class A : Runnable, Base(1), Comparable<A> {}").classes[0]
    expect(cls.superclass?.name).toBe("Base")
    expect(cls.interfaces.map((t) => t.raw)).toEqual(["Runnable", "Comparable<A>"])
  })

  test("companion objects, enums with entry bodies, and nested classes", () => {
    const text = [
      "enum class Color(val rgb: Int) {",
      '    RED(1) { override fun label() = "}" },',
      "    GREEN(2);",
      "    fun hex(): String = rgb.toString(16)",
      "    companion object {",
      "        fun parse(s: String): Color = RED",
      "    }",
      "}",
    ].join("\n")
    const file = parse(text)
    expect(file.classes.map((c) => `${c.fqn}:${c.kind}`)).toEqual([
      "Color:enum",
      "Color.Companion:class",
    ])
    expect(file.classes[0].fields.map((f) => f.name)).toEqual(["rgb"])
    expect(file.classes[0].methods.map((m) => m.name)).toEqual(["hex"])
    expect(file.classes[1].methods.map((m) => m.name)).toEqual(["parse"])
  })

  test("types: nullable, arrays, projections and function types", () => {
    const text =
      "class A(val a: Map<String, List<Int?>>?, val b: Array<String>, val c: List<out Item>, val d: (Int) -> Unit, val e: List<*>)"
    expect(fieldsOf(text)).toEqual([
      "a:Map<String, List<Int>>",
      "b:String[]",
      "c:List<out Item>",
      "d:(Int) -> Unit",
      "e:List<*>",
    ])
    expect(parse(text).classes[0].fields[3].type.name).toBe("Function")
  })

  test("annotations with use-site targets, lists and arrays", () => {
    const text = [
      '@[Controller RequestMapping("/a")]',
      'class A(@field:JsonProperty("x") val x: Int) {',
      '    @GetMapping(value = ["/shop", "/s"])',
      '    fun shop(): String = "shop/index"',
      "}",
    ].join("\n")
    const cls = parse(text).classes[0]
    expect(cls.annotations.map((a) => `${a.name}=${a.value}`)).toEqual([
      "Controller=undefined",
      "RequestMapping=/a",
    ])
    expect(cls.fields[0].annotations.map((a) => `${a.name}=${a.value}`)).toEqual(["JsonProperty=x"])
    expect(cls.methods[0].annotations.map((a) => `${a.name}=${a.value}`)).toEqual([
      "GetMapping=/shop",
    ])
  })

  test("functions: backtick names, generic receivers and vararg", () => {
    const file = parse(
      'fun <T> List<T>.second(): T = this[1]\nfun `a test`(vararg ids: Long) {}\nfun String?.orEmpty() = this ?: ""',
    )
    const fns = file.topLevelFunctions ?? []
    expect(fns.map((f) => f.name)).toEqual(["second", "a test", "orEmpty"])
    expect(fns.map((f) => f.annotations.find((a) => a.name === "Receiver")?.value)).toEqual([
      "List<T>",
      undefined,
      "String?",
    ])
    expect(fns[1].params[0].type.raw).toBe("Long[]")
  })
})

describe("kotlin names, half-typed types and annotation paths", () => {
  const parse = (text: string) => parseKotlin(text, "/X.kt")

  test("a name with a combining mark keeps it", () => {
    const cls = parse("class A(val cafe\u0301: String) {\n  val størrelse = 1\n}").classes[0]
    expect(cls.fields.map((f) => f.name)).toEqual(["cafe\u0301", "størrelse"])
  })

  test("a property or function still being typed doesn't take the next line's declaration", () => {
    const cls = parse(
      "class Draft {\n  val name:\n  val age: Int\n  fun\n  fun real(x: Int): Int = x\n}",
    ).classes[0]
    expect(cls.fields.map((f) => `${f.name}:${f.type.raw}`)).toEqual(["name:Object", "age:Int"])
    expect(cls.methods.map((m) => m.name)).toEqual(["real"])
    // A function named after a modifier word on the same line is a function.
    const named = parse("class N {\n  fun value() = 1\n  fun data(): Int = 2\n  fun open() {}\n}")
      .classes[0]
    expect(named.methods.map((m) => m.name)).toEqual(["value", "data", "open"])
  })

  test("Spring's path attribute counts as the mapping's value", () => {
    const text =
      '@RequestMapping(path = ["/a", "/b"])\nclass C {\n  @GetMapping(path = ["/x"])\n  fun x() = "v"\n}'
    const cls = parse(text).classes[0]
    expect(cls.annotations[0].value).toBe("/a")
    expect(cls.methods[0].annotations[0].value).toBe("/x")
  })
})

describe("kotlin tokenizer", () => {
  const values = (text: string) => tokenizeKotlin(text).map((t) => t.value)

  test("a string with templates is one token", () => {
    expect(values('a = "x ${b["c"]} ${ {1}() } $d" + e')).toEqual([
      "a",
      "=",
      '"x ${b["c"]} ${ {1}() } $d"',
      "+",
      "e",
    ])
  })

  test("raw strings end at the last of their closing quotes", () => {
    expect(values('"""a "" ${"\\"\\"\\""} b"""" x')).toEqual(['"""a "" ${"\\"\\"\\""} b""""', "x"])
  })

  test("an unclosed line string or template ends at its line", () => {
    expect(values('a = "open\nb')).toEqual(["a", "=", '"open', "b"])
    expect(values('a = "${open\nb')).toEqual(["a", "=", '"${open', "b"])
    // A template over lines in a string that doesn't close on that line: the string ends
    // before the space that holds the template's first break, and the rest is code again.
    expect(values('a = "${ run {\n  c } } ${ y\n }\nb')).toEqual([
      "a",
      "=",
      '"${ run {',
      "c",
      "}",
      "}",
      "$",
      "{",
      "y",
      "}",
      "b",
    ])
    expect(values('a = "${ x /*\n c */ }\nb')).toEqual(["a", "=", '"${ x', "}", "b"])
    expect(values('a = "x ${ y\n  c\n  d = "${ f(\n}').slice(0, 5)).toEqual([
      "a",
      "=",
      '"x ${ y',
      "c",
      "d",
    ])
  })

  test("a template with an open bracket goes on to the next line", () => {
    expect(values('"${format(\n  a,\n)}" x')).toEqual(['"${format(\n  a,\n)}"', "x"])
    // Never closed: the string ends at the template's first line break.
    expect(values('a = "${f(\nb')).toEqual(["a", "=", '"${f(', "b"])
  })

  test("block comments nest, and a line break inside one counts", () => {
    const tokens = tokenizeKotlin("a /* x /* y */\n */ b c")
    expect(tokens.map((t) => [t.value, t.nl])).toEqual([
      ["a", true],
      ["b", true],
      ["c", false],
    ])
  })

  test("backtick names, chars and code points outside the BMP", () => {
    expect(values("`a b` '\\'' '\"' 😀 ->")).toEqual(["`a b`", "'\\''", "'\"'", "😀", "->"])
  })

  test("templates nested past the limit read as text, without overflowing the stack", () => {
    const depth = 50_000
    const text = `${'"${'.repeat(depth)}x${'}"'.repeat(depth)} after`
    expect(tokenizeKotlin(text).at(-1)?.value).toBe("after")
  })
})

describe("kotlin attributes passed in forms the model used to miss", () => {
  const modelOf = (text: string) => new JavaModel([parseKotlin(`package a\n${text}`, "/K.kt")])
  const typed = (model: JavaModel, view: string) =>
    model.attributesForView(view).map((a) => `${a.name}:${a.type.raw}`)

  test("@ModelAttribute(name = …) names the attribute, as Spring's alias of value", () => {
    const model = modelOf(
      '@Controller\nclass K {\n  @ModelAttribute(name = "regions")\n  fun all(): List<Region> = listOf()\n  @GetMapping(name = "page", value = ["/s"])\n  fun s(@ModelAttribute(binding = false, name = "signup") form: Form) = "s"\n}',
    )
    expect(typed(model, "s")).toEqual(["regions:List<Region>", "signup:Form"])
    const s = parseKotlin('class K {\n  @GetMapping(name = "page") fun s() = "s"\n}', "/K.kt")
      .classes[0].methods[0]
    expect(s.annotations[0].value).toBeUndefined()
  })

  test("a map factory with nested type arguments, comments or commas in strings", () => {
    const model = modelOf(
      '@Controller\nclass K {\n  @GetMapping("/a") fun a() = ModelAndView("a", mapOf<String, List<Item>>("items" to listOf()))\n  @GetMapping("/b") fun b() = ModelAndView("b", mapOf(/* x */ "t" to "a, (b", // n\n    "n" to 1))\n  @GetMapping("/c") fun c(model: Model): String {\n    model.addAttribute(// note\n      "user", User())\n    return "c"\n  }\n}\nclass User',
    )
    expect(typed(model, "a")).toEqual(["items:List<Object>"])
    expect(typed(model, "b")).toEqual(["t:String", "n:Integer"])
    expect(typed(model, "c")).toEqual(["user:User"])
  })

  test("addAllAttributes and mergeAttributes give the keys of the map they are given", () => {
    const model = modelOf(
      '@Controller\nclass K {\n  @GetMapping("/a") fun a(model: Model): String {\n    model.addAllAttributes(mapOf("a" to 1, "b" to "x"))\n    val extra = mapOf("c" to 2)\n    model.mergeAttributes(extra)\n    return "a"\n  }\n}',
    )
    expect(typed(model, "a")).toEqual(["a:Integer", "b:String", "c:Integer"])
  })

  test("Ktor's named template and model arguments", () => {
    const model = modelOf(
      'fun Application.routes() {\n  routing {\n    get("/") { call.respond(PebbleContent(template = "index.peb", model = mapOf("me" to 1))) }\n    get("/h") { call.respond(PebbleContent(model = mapOf("topic" to "x"), template = "help.peb")) }\n    get("/r") { call.respondTemplate("r.peb", model = mapOf("n" to 1)) }\n  }\n}',
    )
    expect(typed(model, "index.peb")).toEqual(["me:Integer"])
    expect(typed(model, "help.peb")).toEqual(["topic:String"])
    expect(typed(model, "r.peb")).toEqual(["n:Integer"])
  })
})

describe("kotlin maps with calls after them", () => {
  const modelOf = (text: string) => new JavaModel([parseKotlin(`package a\n${text}`, "/K.kt")])
  const names = (model: JavaModel, view: string) => model.attributesForView(view).map((a) => a.name)

  test("toMutableMap, toMap, + and plus keep or add keys; other calls give none", () => {
    const model = modelOf(
      [
        "fun Route.r() {",
        '  get("/a") {',
        '    val m = mapOf("a" to 1).toMutableMap()',
        '    m["b"] = 2',
        '    call.respond(PebbleContent("a", m))',
        "  }",
        '  get("/b") { call.respond(PebbleContent("b", mapOf("a" to 1) + mapOf("b" to 2))) }',
        '  get("/c") { call.respond(PebbleContent("c", mapOf("a" to 1).plus(mapOf("b" to 2)).toMap())) }',
        '  get("/d") { call.respond(PebbleContent("d", mapOf("a" to 1) + ("b" to 2))) }',
        '  get("/e") { call.respond(PebbleContent("e", mapOf("a" to mapOf("b" to 1)).getValue("a"))) }',
        '  get("/f") { call.respond(PebbleContent("f", mapOf("a" to 1).filterKeys { it != "a" })) }',
        "}",
        "@Controller",
        "class K {",
        '  @GetMapping("/g") fun g() = ModelAndView("g", mapOf("a" to 1).toMutableMap())',
        "}",
      ].join("\n"),
    )
    expect(names(model, "a")).toEqual(["a", "b"])
    expect(names(model, "b")).toEqual(["a", "b"])
    expect(names(model, "c")).toEqual(["a", "b"])
    expect(names(model, "d")).toEqual(["a", "b"])
    expect(names(model, "e")).toEqual([])
    expect(names(model, "f")).toEqual([])
    expect(names(model, "g")).toEqual(["a"])
  })

  test("a string that holds ` to ` is a key or a value, not a pair", () => {
    const model = modelOf(
      '@Controller\nclass K {\n  @GetMapping("/a") fun a() = ModelAndView("a", mapOf("go to x" to 1, "b" to "a to b"))\n}',
    )
    expect(names(model, "a")).toEqual(["go to x", "b"])
  })

  test("Javalin's named filePath and model arguments", () => {
    const model = modelOf(
      'fun handler(ctx: Context) {\n  ctx.render(filePath = "j.peb", model = mapOf("a" to 1))\n  ctx.render(model = mapOf("b" to 1), filePath = "k.peb")\n}',
    )
    expect(names(model, "j.peb")).toEqual(["a"])
    expect(names(model, "k.peb")).toEqual(["b"])
  })
})

describe("kotlin sums of maps and additions to a local map", () => {
  const modelOf = (text: string) => new JavaModel([parseKotlin(`package a\n${text}`, "/K.kt")])
  const names = (model: JavaModel, view: string) => model.attributesForView(view).map((a) => a.name)

  test("+= and putAll add to a local map", () => {
    const model = modelOf(
      'fun Route.r() {\n  get("/") {\n    val m = mutableMapOf<String, Any>("a" to 1)\n    m += "b" to 2\n    m += mapOf("c" to 3)\n    m.putAll(mapOf("d" to 4))\n    call.respond(PebbleContent("v", m))\n  }\n}',
    )
    expect(names(model, "v")).toEqual(["a", "b", "c", "d"])
  })

  test("a pair with a constant for its key gives no name, and the others still count", () => {
    const model = modelOf(
      'fun Route.r() {\n  get("/") { call.respond(PebbleContent("v", mapOf(KEY to 1, "b" to 2))) }\n}',
    )
    expect(names(model, "v")).toEqual(["b"])
  })

  test("sums and brackets nested past the depth limit give no keys", () => {
    const model = modelOf(
      'fun Route.r() {\n  get("/") { call.respond(PebbleContent("v", mapOf("a" to 1) + (mapOf("b" to 2) + (mapOf("c" to 3) + (mapOf("d" to 4)))))) }\n}',
    )
    expect(names(model, "v")).toEqual(["a", "b"])
  })
})

describe("a local map that is added to itself", () => {
  const names = (text: string, kotlin: boolean, view: string) => {
    const file = kotlin ? parseKotlin(text, "/K.kt") : parseJava(text, "/C.java")
    return new JavaModel([file]).attributesForView(view).map((a) => a.name)
  }

  test("still holds each key once, however often it is added", () => {
    const kotlin = `package a\nfun Route.f() {\n  get("/") {\n    val m = mutableMapOf<String, Any>("a" to 1)\n${"    m += m\n".repeat(1000)}    call.respond(PebbleContent("v", m))\n  }\n}`
    expect(names(kotlin, true, "v")).toEqual(["a"])
    const java = `package a;\nclass C {\n  void f(Context ctx) {\n    Map<String, Object> m = new HashMap<>(Map.of("a", 1));\n${"    m.putAll(m);\n".repeat(1000)}    ctx.render("v", m);\n  }\n}`
    expect(names(java, false, "v")).toEqual(["a"])
  })

  test("a key added to a copy of a local map doesn't reach the map itself", () => {
    const text = `package a\nfun Route.f() {\n  get("/") {\n    val m = mapOf("a" to 1)\n    call.respond(PebbleContent("v", m.plus("b" to 2)))\n    call.respond(PebbleContent("w", m))\n  }\n}`
    expect(names(text, true, "v")).toEqual(["a", "b"])
    expect(names(text, true, "w")).toEqual(["a"])
  })
})
