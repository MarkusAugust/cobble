import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import {
  type JavaFile,
  JavaModel,
  maskJava,
  parseJava,
  parseKotlin,
  parseType,
  splitArgs,
  textBlock,
} from "../../../src/core"
import { matchBrackets, tokenizeJava } from "../../../src/core/java/tokens"

const root = join(import.meta.dir, "..", "fixtures", "java")
function loadAll(dir: string, out: JavaFile[] = []): JavaFile[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) loadAll(full, out)
    else if (entry.endsWith(".java")) out.push(parseJava(readFileSync(full, "utf8"), full))
  }
  return out
}
const files = loadAll(root)
const model = new JavaModel(files)
const cls = (name: string) => files.flatMap((f) => f.classes).find((c) => c.name === name)

describe("java parser", () => {
  test("types", () => {
    expect(parseType("List<Item>")).toMatchObject({ name: "List", args: [{ name: "Item" }] })
    expect(parseType("java.util.Map<String, List<Item>>")).toMatchObject({
      name: "Map",
      args: [{ name: "String" }, { name: "List", args: [{ name: "Item" }] }],
    })
    expect(parseType("Item[]")).toMatchObject({ name: "Array", args: [{ name: "Item" }] })
    expect(parseType("final @Nonnull String")).toMatchObject({ name: "String" })
  })

  test("classes, members and annotations", () => {
    const user = cls("User")
    expect(user).toBeDefined()
    expect(user?.fqn).toBe("com.example.User")
    expect(user?.superclass?.name).toBe("BaseEntity")
    expect(user?.interfaces.map((i) => i.name)).toEqual(["Named"])
    expect(user?.fields.map((f) => f.name)).toEqual([
      "name",
      "active",
      "address",
      "orders",
      "loginCount",
      "CONSTANT",
    ])
    expect(user?.methods.map((m) => m.name)).toEqual([
      "getName",
      "isActive",
      "getAddress",
      "getOrders",
      "hasOrders",
      "displayName",
      "setName",
      "secret",
      "of",
    ])
    expect(user?.methods.find((m) => m.name === "of")?.modifiers).toContain("static")
    const controller = cls("UserController")
    expect(controller?.annotations.map((a) => `${a.name}${a.value ? `=${a.value}` : ""}`)).toEqual([
      "Controller",
      "RequestMapping=/users",
    ])
    const list = controller?.methods.find((m) => m.name === "list")
    expect(list?.annotations[0].name).toBe("GetMapping")
    expect(list?.params.map((p) => `${p.type.name} ${p.name}`)).toEqual(["Model model", "int page"])
    expect(list?.params[1].annotations[0]).toMatchObject({ name: "RequestParam" })
    expect(list?.body).toContain('return "users/list"')
    const address = cls("Address")
    expect(address?.kind).toBe("record")
    expect(address?.recordComponents.map((c) => `${c.type.name} ${c.name}`)).toEqual([
      "String street",
      "String city",
      "int zip",
    ])
    expect(cls("ShoutFilter")?.fqn).toBe("com.example.pebble.AppExtension.ShoutFilter")
  })
})

describe("java model", () => {
  test("properties from getters, records, lombok, public fields and inheritance", () => {
    const names = (t: string) => model.propertiesOf(t).map((p) => `${p.name}:${p.type.name}`)
    expect(names("User")).toEqual(
      [
        "name:String",
        "active:boolean",
        "address:Address",
        "orders:List",
        "orders:boolean".replace("orders:boolean", "loginCount:int"),
        "displayName:String",
        "id:Long",
      ].filter((x) => !x.startsWith("orders:boolean")),
    )
    expect(names("Address")).toEqual(["street:String", "city:String", "zip:int"])
    expect(names("Order")).toEqual(["number:String", "total:BigDecimal"])
    expect(names("String")).toEqual([])
    expect(model.elementType(parseType("List<Order>"))?.name).toBe("Order")
    expect(model.resolveChain(parseType("User"), ["address", "city"])?.name).toBe("String")
    expect(model.resolveChain(parseType("User"), ["nope"])).toBeUndefined()
  })

  test("controllers: view names and typed attributes", () => {
    expect(model.viewNames().sort()).toEqual(["users/detail", "users/list"])
    const list = model.attributesForView("users/list")
    expect(list.map((a) => `${a.name}:${a.type.raw}${a.global ? "!" : ""}`)).toEqual([
      "siteName:String",
      "users:List<User>",
      "page:int",
      "title:String",
      "year:Integer!",
      "settings:Settings!",
    ])
    const detail = model.attributesForView("users/detail")
    expect(detail.map((a) => `${a.name}:${a.type.raw}`)).toEqual([
      "siteName:String",
      "user:User",
      "orders:List<Order>",
      "current:User",
      "form:UserForm",
      "saved:Boolean",
      "year:Integer",
      "settings:Settings",
    ])
    expect(detail.find((a) => a.name === "user")?.methodName).toBe("detail")
    expect(model.attributesForView("unknown").map((a) => a.name)).toEqual(["year", "settings"])
  })

  test("pebble extensions from registrations and implementations", () => {
    const ext = model.extensions
      .map((e) => `${e.kind}:${e.name}(${e.params.join(",")})@${e.className}`)
      .sort()
    expect(ext).toEqual([
      "filter:money(currency,locale)@MoneyFilter",
      "filter:shout()@ShoutFilter",
      "filter:slugify(separator)@UnregisteredFilter",
      "function:asset(path)@AssetFunction",
      "test:adult()@AdultTest",
    ])
  })

  test("a registered implementation is listed once, whatever the file order", () => {
    const impl = parseJava(
      `package x;
public class MoneyFilter implements Filter {
    public List<String> getArgumentNames() { return List.of("currency"); }
}`,
      "/src/x/MoneyFilter.java",
    )
    const extension = parseJava(
      `package x;
public class ShopExtension extends AbstractExtension {
    public Map<String, Filter> getFilters() { return Map.of("price", new MoneyFilter()); }
}`,
      "/src/x/ShopExtension.java",
    )
    for (const order of [
      [impl, extension],
      [extension, impl],
    ]) {
      const ext = new JavaModel(order).extensions.map((e) => `${e.kind}:${e.name}@${e.className}`)
      expect(ext).toEqual(["filter:price@MoneyFilter"])
    }
  })
})

describe("parseJava on constructs that broke the regex parser", () => {
  const only = (src: string) => parseJava(src, "/X.java").classes[0]

  test("class annotations with array arguments are kept", () => {
    const cls = only('@Controller @RequestMapping({"/x","/y"}) public class X {}')
    expect(cls.annotations.map((a) => [a.name, a.value])).toEqual([
      ["Controller", undefined],
      ["RequestMapping", "/x"],
    ])
  })

  test("fields with call and constructor initializers are kept", () => {
    const cls = only(
      "class X { private List<String> items = new ArrayList<>(); String name = compute(); }",
    )
    expect(cls.fields.map((f) => [f.name, f.type.raw, f.initializer])).toEqual([
      ["items", "List<String>", "new ArrayList<>()"],
      ["name", "String", "compute()"],
    ])
    expect(cls.methods).toEqual([])
  })

  test("an annotation with named arguments does not become the field", () => {
    const cls = only("class X { @Size(min = 1, max = 2) private String name; }")
    expect(cls.fields.map((f) => [f.name, f.type.name, f.annotations[0]?.name])).toEqual([
      ["name", "String", "Size"],
    ])
  })

  test("a generic method's type parameters are not part of its return type", () => {
    const cls = only(
      "class X { public <T extends Comparable<T>> List<Map<String, T>> getItems() { return null; } }",
    )
    expect(cls.methods[0].returnType.raw).toBe("List<Map<String, T>>")
  })

  test("enum constants, anonymous classes and lambdas don't become members", () => {
    const cls = only(`enum Color {
      RED("r"), GREEN("g") { @Override String x() { return ""; } };
      private final String code;
      private final Runnable r = () -> { run(); };
      private final Comparator<String> c = new Comparator<String>() { public int compare(String a, String b) { return 0; } };
      Color(String code) { this.code = code; }
      public String getCode() { return code; }
    }`)
    expect(cls.fields.map((f) => f.name)).toEqual(["code", "r", "c"])
    expect(cls.methods.map((m) => m.name)).toEqual(["<init>", "getCode"])
  })
})

describe("parseJava on constructs found by an adversarial review", () => {
  const only = (src: string) => parseJava(src, "/X.java").classes[0]

  test("commas in explicit type arguments of an initializer don't start new fields", () => {
    const cls = only(`@Data class Form {
      private Map<String, Object[]> extra = new LinkedHashMap<String, Object[]>();
      private BiFunction<String,String,String> join = new BiFunction<String, String, String>() {
        public String apply(String a, String b) { return a + b; }
      };
      private Map<String, Integer> empty = Collections.<String, Object[]>emptyMap(), other = null;
      private Tuple t = Tuple.<A, B, C>of(), o = null;
      private boolean small = a < b, big = c > d;
    }`)
    expect(cls.fields.map((f) => [f.name, f.initializer?.split("\n")[0]])).toEqual([
      ["extra", "new LinkedHashMap<String, Object[]>()"],
      ["join", "new BiFunction<String, String, String>() {"],
      ["empty", "Collections.<String, Object[]>emptyMap()"],
      ["other", "null"],
      ["t", "Tuple.<A, B, C>of()"],
      ["o", "null"],
      ["small", "a < b"],
      ["big", "c > d"],
    ])
  })

  test("type annotations on array dimensions and inside qualified names are skipped", () => {
    const cls = only(`class X {
      String @NonNull [] names;
      java.util.@Nullable List<String> xs;
      public String @Nullable [] all() { return null; }
    }`)
    expect(cls.fields.map((f) => [f.name, f.type.raw])).toEqual([
      ["names", "String[]"],
      ["xs", "java.util.List<String>"],
    ])
    expect(cls.methods.map((m) => [m.name, m.returnType.raw])).toEqual([["all", "String[]"]])
  })

  test("type arguments in method references and instanceof patterns don't start new fields", () => {
    const cls = only(`class X {
      Supplier<Triple<A, B, C>> s = Triple<A, B, C>::new, s2 = HashMap<String, int[]>::new;
      Function<Object[], List<Object>> f = Arrays::<Object, Object, Object>asList;
      boolean b = o instanceof Triple<A, B, C> t && t.ok(), c = false;
    }`)
    expect(cls.fields.map((f) => [f.name, f.initializer])).toEqual([
      ["s", "Triple<A, B, C>::new"],
      ["s2", "HashMap<String, int[]>::new"],
      ["f", "Arrays::<Object, Object, Object>asList"],
      ["b", "o instanceof Triple<A, B, C> t && t.ok()"],
      ["c", "false"],
    ])
  })

  test("an annotated varargs parameter is read", () => {
    const cls = only("class X { void f(String @A ... xs) {} }")
    expect(cls.methods[0].params.map((p) => [p.name, p.type.raw])).toEqual([["xs", "String[]"]])
  })

  test("an annotation type declares an interface with its elements as methods", () => {
    const cls = only(
      'public @interface Route { String value() default ""; int[] codes() default {200}; }',
    )
    expect(cls.kind).toBe("interface")
    expect(cls.methods.map((m) => `${m.returnType.raw} ${m.name}`)).toEqual([
      "String value",
      "int[] codes",
    ])
  })
})

describe("tokenizeJava", () => {
  const values = (src: string) => tokenizeJava(src).map((t) => `${t.kind}:${t.value}`)

  test("comments are dropped, and a block comment ends only at */", () => {
    expect(values("a // b {\nc /* d * / } */ e")).toEqual(["ident:a", "ident:c", "ident:e"])
  })

  test("strings and chars keep escapes and stop at the end of their line", () => {
    expect(values('"a\\"b" x')).toEqual(['string:"a\\"b"', "ident:x"])
    expect(values("'\\'' '\"' y")).toEqual(["char:'\\''", "char:'\"'", "ident:y"])
    expect(values('"open\nnext')).toEqual(['string:"open', "ident:next"])
  })

  test("a text block may hold quotes and ends at three of them", () => {
    expect(values('"""\n a " "" \\""" b\n""" z')).toEqual([
      'string:"""\n a " "" \\""" b\n"""',
      "ident:z",
    ])
  })

  test("names may use any letter, and numbers keep their suffixes", () => {
    expect(values("ærlig 名前 $x 1_000L 0x1F 2.5e-3f")).toEqual([
      "ident:ærlig",
      "ident:名前",
      "ident:$x",
      "number:1_000L",
      "number:0x1F",
      "number:2.5e-3f",
    ])
  })

  test("brackets match per kind, and an unclosed one points past the end", () => {
    const tokens = tokenizeJava("{ ) ( [ }")
    const match = matchBrackets(tokens)
    expect(match[0]).toBe(4)
    expect(match[2]).toBe(tokens.length)
    expect(match[3]).toBe(tokens.length)
  })
})

describe("Spring model gaps found from the documentation", () => {
  const modelOf = (...sources: string[]) =>
    new JavaModel(sources.map((s, i) => parseJava(s, `/F${i}.java`)))
  const names = (list: { name: string }[]) => list.map((a) => a.name)

  test("new ModelAndView(view, name, object) gives the view that attribute", () => {
    const model = modelOf(
      'package a;\n@Controller\npublic class C {\n  @GetMapping("/o")\n  public ModelAndView list() {\n    List<Order> all = orders.findAll();\n    return new ModelAndView("orders/list", "orders", all);\n  }\n}',
    )
    const [orders] = model.attributesForView("orders/list")
    expect(orders?.name).toBe("orders")
    expect(orders?.type.raw).toBe("List<Order>")
  })

  test("a void @ModelAttribute method in a @ControllerAdvice adds global attributes", () => {
    const model = modelOf(
      'package a;\n@ControllerAdvice\npublic class Common {\n  @ModelAttribute\n  public void addCommon(Model model) {\n    model.addAttribute("buildVersion", "1.4.2");\n  }\n}',
    )
    const found = model.allGlobalAttributes().find((a) => a.name === "buildVersion")
    expect(found).toMatchObject({ global: true, type: { name: "String" } })
  })

  test("a void @ModelAttribute method in a @Controller adds to that controller's views", () => {
    const model = modelOf(
      'package a;\n@Controller\npublic class Shop {\n  @ModelAttribute\n  public void common(Model model) {\n    model.addAttribute("currency", "NOK");\n  }\n  @GetMapping("/s")\n  public String shop() { return "shop/index"; }\n}',
    )
    expect(model.attributesForView("shop/index").map((a) => `${a.name}:${a.global}`)).toEqual([
      "currency:false",
    ])
    expect(model.allGlobalAttributes()).toEqual([])
  })

  test("@RestController and @ResponseBody handlers render no template", () => {
    const model = modelOf(
      'package a;\n@RestController\npublic class Api {\n  @GetMapping("/h")\n  public String hello(Model model) {\n    model.addAttribute("ignored", "x");\n    return "hello";\n  }\n}',
      'package a;\n@Controller\npublic class Mixed {\n  @GetMapping("/p")\n  @ResponseBody\n  public String ping() { return "pong"; }\n  @GetMapping("/v")\n  public String view() { return "real/view"; }\n}',
    )
    expect(model.viewNames().sort()).toEqual(["real/view"])
  })

  test("a ModelAndView from a @RestController or @ResponseBody handler still renders its view", () => {
    const model = modelOf(
      'package a;\n@RestController\npublic class Api {\n  @GetMapping("/page")\n  public ModelAndView page() {\n    return new ModelAndView("api/page", "x", 1);\n  }\n  @GetMapping("/json")\n  @ResponseBody\n  public String json() { return "not-a-view"; }\n}',
    )
    expect(model.viewNames()).toEqual(["api/page"])
    expect(model.attributesForView("api/page").map((a) => `${a.name}:${a.type.raw}`)).toEqual([
      "x:Integer",
    ])
  })

  test("which Function a class implements follows Java's import rules", () => {
    const kinds = (source: string) => modelOf(source).extensions.map((e) => e.name)
    // A single-type import wins over a wildcard one, for the old Pebble package too.
    expect(
      kinds(
        "package a;\nimport java.util.function.*;\nimport com.mitchellbosecke.pebble.extension.Function;\npublic class ShoutFunction implements Function {}",
      ),
    ).toEqual(["shout"])
    // Pebble's Function takes no type arguments, so one with them is the JDK's.
    expect(
      kinds(
        "package a;\nimport java.util.function.Function;\npublic class Upper implements Function<java.lang.String, String> {}",
      ),
    ).toEqual([])
    // A qualified name decides by its package, whatever is imported.
    expect(
      kinds(
        "package a;\nimport java.util.function.Function;\npublic class TrimFunction implements io.pebbletemplates.pebble.extension.Function {}",
      ),
    ).toEqual(["trim"])
    expect(kinds("package a;\npublic class Raw implements java.util.function.Function {}")).toEqual(
      [],
    )
    // Without any import, Function is Pebble's, as before.
    expect(kinds("package a;\npublic class LowerFunction implements Function {}")).toEqual([
      "lower",
    ])
  })

  test("a class implementing java.util.function.Function is not a Pebble function", () => {
    const model = modelOf(
      "package a;\nimport java.util.function.Function;\npublic class Slugifier implements Function<String, String> {\n  public String apply(String s) { return s; }\n}",
      "package a;\npublic class Upper implements java.util.function.Function<String, String> {\n  public String apply(String s) { return s; }\n}",
      'package a;\nimport io.pebbletemplates.pebble.extension.Function;\npublic class ShoutFunction implements Function {\n  public List<String> getArgumentNames() { return List.of("text"); }\n}',
    )
    expect(model.extensions.map((e) => `${e.kind}:${e.name}`)).toEqual(["function:shout"])
    expect(names(model.extensions)).not.toContain("slugifier")
  })
})

describe("Unicode names and line endings", () => {
  const model2 = (m: JavaModel, view: string) =>
    m.attributesForView(view).map((a) => `${a.name}:${a.type.raw}`)

  test("a name with a combining mark keeps it", () => {
    const text = "class Bruker {\n  String café;\n  int størrelse;\n  double \u{1D465};\n}"
    expect(parseJava(text, "/B.java").classes[0].fields.map((f) => f.name)).toEqual([
      "café",
      "størrelse",
      "\u{1D465}",
    ])
  })

  test("a getter whose property starts with a non-ASCII capital is a property", () => {
    const text =
      "public class Bruker {\n  public boolean getÆrlighet() { return true; }\n  public int getÅr() { return 1; }\n}"
    const model = new JavaModel([parseJava(text, "/B.java")])
    expect(
      model
        .propertiesOf("Bruker")
        .map((p) => p.name)
        .sort(),
    ).toEqual(["år", "ærlighet"])
  })

  test("a file with lone CR line breaks ends its line comments at them", () => {
    const text = "package a;\r// a comment\rclass Cr {\r  // another\r  int x;\r}\r"
    const cls = parseJava(text, "/Cr.java").classes[0]
    expect(cls?.name).toBe("Cr")
    expect(cls?.fields.map((f) => f.name)).toEqual(["x"])
  })

  test("lone CR line breaks end comments and strings inside method bodies too", () => {
    const text =
      'package a;\r@Controller\rclass C {\r  @GetMapping("/x")\r  String x(Model model) {\r    // a comment\r    String broken = "never closed\r    model.addAttribute("user", new User());\r    return "view";\r  }\r}\r'
    const model = new JavaModel([parseJava(text, "/C.java")])
    expect(model.attributesForView("view").map((a) => a.name)).toEqual(["user"])
    expect(tokenizeJava('a = "open\rb').map((t) => t.value)).toEqual(["a", "=", '"open', "b"])
  })

  test("a Kotlin template over several lines doesn't end its string at the line break", () => {
    for (const template of [
      '"n: ${\n      listOf(1).size\n    }"',
      '"n: ${\n      listOf(1).joinToString { it.toString() }\n    }"',
      '"n: ${\n      mapOf("k" to 1).size\n    }"',
    ]) {
      const text = `package a\n@Controller\nclass K {\n  @GetMapping("/k")\n  fun k(model: Model): String {\n    val label = ${template}\n    model["order"] = Order()\n    return "kview"\n  }\n}\nclass Order`
      const model = new JavaModel([parseKotlin(text, "/K.kt")])
      expect(model.viewNames()).toEqual(["kview"])
      expect(model.attributesForView("kview").map((a) => a.name)).toEqual(["order"])
    }
  })

  test("${ in a Java string is text, not a template, inside blocks too", () => {
    const text = `package a;
@Controller
class C {
  @GetMapping("/x")
  String x(Model model, List<String> keys, String s, boolean flag) {
    for (String k : keys) {
      s = s.replace("\${", "");
      model.addAttribute("loop", new Order());
    }
    if (flag) {
      StringBuilder sb = new StringBuilder();
      sb.append("\${"); sb.append(s); sb.append("}");
      model.addAttribute("branch", new Order());
    }
    return "view";
  }
}
class Order {}
`
    const model = new JavaModel([parseJava(text, "/C.java")])
    expect(model.attributesForView("view").map((a) => a.name)).toEqual(["loop", "branch"])
  })

  test("a string ending in $ or holding ${…} in Java ends at its quote", () => {
    const text =
      'package a;\n@Controller\nclass C {\n  @Value("${app.name}") String app;\n  @GetMapping("/x")\n  String x(Model model, String s) {\n    if (s.matches("^a$")) model.addAttribute("user", new User());\n    return "view";\n  }\n}\nclass User {}'
    const model = new JavaModel([parseJava(text, "/C.java")])
    expect(model.attributesForView("view").map((a) => a.name)).toEqual(["user"])
  })

  test("a call to a non-ASCII getter takes the property's type", () => {
    const text =
      'package a;\n@Controller\nclass C {\n  @GetMapping("/x")\n  String x(Model model) {\n    Bruker b = new Bruker();\n    model.addAttribute("ærlig", b.getÆrlighet());\n    return "view";\n  }\n}\nclass Bruker {\n  public Boolean getÆrlighet() { return true; }\n}'
    const model = new JavaModel([parseJava(text, "/C.java")])
    expect(model.attributesForView("view").map((a) => `${a.name}:${a.type.name}`)).toEqual([
      "ærlig:Boolean",
    ])
  })

  test("variables, constructors, maps and registrations with non-ASCII names are followed", () => {
    const java = `package a;
@Controller
class C {
  @GetMapping("/x")
  String x(Model model) {
    Bøker bøker = new Bøker();
    model.addAttribute("hylle", bøker);
    model.addAttribute("tittel", bøker.tittel);
    Map<String, Object> kart = new HashMap<>();
    kart.put("ørret", new Fisk());
    String username = "u";
    Integer name = 1;
    model.addAttribute("navn", name);
    return new ModelAndView("view", kart).getViewName();
  }
  @GetMapping("/y")
  String y(Model model) {
    model.addAttribute("ål", new Ål("x"));
    return "view";
  }
}
class Bøker { public String tittel; }
class Fisk {}
class Ål { Ål(String s) {} }
class Utvidelse extends AbstractExtension {
  public Map<String, Filter> getFilters() {
    Map<String, Filter> filtre = new HashMap<>();
    filtre.put("stor", new StørFilter());
    return filtre;
  }
}
class StørFilter implements Filter {}
`
    const model = new JavaModel([parseJava(java, "/C.java")])
    const attrs = model.attributesForView("view").map((a) => `${a.name}:${a.type.raw}`)
    expect(attrs).toEqual(
      expect.arrayContaining(["hylle:Bøker", "tittel:String", "navn:Integer", "ål:Ål"]),
    )
    expect(model.extensions.map((e) => `${e.name}:${e.className}`)).toContain("stor:StørFilter")
    // Each pattern that reads a name, with a name that starts outside ASCII, plus a map whose
    // name ends another one (`ekart` before `kart`), which only a real name boundary tells apart.
    const paths = new JavaModel([
      parseJava(
        `package a;
@Controller
class D {
  @GetMapping("/a")
  ModelAndView a() {
    Bøker bøker = new Bøker();
    Map<String, Object> ønsker = new HashMap<>();
    ønsker.put("størrelse", bøker.størrelse);
    ønsker.put("ærlig", bøker.getÆrlighet());
    return new ModelAndView("paths/a", ønsker);
  }
  @GetMapping("/b")
  ModelAndView b() {
    Map<String, Object> ekart = Map.of("feil", 1);
    Map<String, Object> kart = new HashMap<>();
    kart.put("riktig", "x");
    return new ModelAndView("paths/b", kart);
  }
}
@Data
class Bøker { public Integer størrelse; private Boolean ærlighet; }
`,
        "/D.java",
      ),
    ])
    expect(model2(paths, "paths/a")).toEqual(["størrelse:Integer", "ærlig:Boolean"])
    expect(model2(paths, "paths/b")).toEqual(["riktig:String"])
    // Maps followed only through their variable: an initializer, and a Javalin render.
    const viaVariable = new JavaModel([
      parseJava(
        `package a;
class App {
  void routes(Javalin app) {
    app.get("/j", ctx -> {
      Map<String, Object> ønsker = new HashMap<>();
      ønsker.put("antall", 1);
      ctx.render("javalin.peb", ønsker);
    });
  }
}
@Controller
class E {
  @GetMapping("/c")
  ModelAndView c() {
    Map<String, Object> ønske = Map.of("tall", 2);
    return new ModelAndView("paths/c", ønske);
  }
}
`,
        "/App.java",
      ),
    ])
    expect(model2(viaVariable, "javalin.peb")).toEqual(["antall:Integer"])
    expect(model2(viaVariable, "paths/c")).toEqual(["tall:Integer"])
    const kotlin = parseKotlin(
      'package a\n@Controller\nclass K {\n  @GetMapping("/k")\n  fun k(model: Model): String {\n    model["øl"] = Øl(1)\n    return "kview"\n  }\n}',
      "/K.kt",
    )
    // Øl is declared in Java: the Kotlin parser on master doesn't read non-ASCII class names yet.
    const øl = parseJava("package a;\npublic class Øl { public Øl(int n) {} }", "/Øl.java")
    expect(
      new JavaModel([kotlin, øl]).attributesForView("kview").map((a) => `${a.name}:${a.type.raw}`),
    ).toEqual(["øl:Øl"])
  })

  test("Spring's path attribute counts as the mapping's value", () => {
    const text =
      '@Controller\n@RequestMapping(path = {"/a", "/b"})\nclass C {\n  @GetMapping(path = "/x") String x() { return "v"; }\n}'
    const cls = parseJava(text, "/C.java").classes[0]
    expect(cls.annotations[1].value).toBe("/a")
    expect(cls.methods[0].annotations[0].value).toBe("/x")
  })

  test("Kotlin's mutable collections have element types", () => {
    const model = new JavaModel([])
    for (const name of ["MutableList", "MutableSet", "MutableCollection"]) {
      expect(
        model.elementType({
          raw: `${name}<Order>`,
          name,
          args: [{ raw: "Order", name: "Order", args: [] }],
        })?.name,
      ).toBe("Order")
    }
    // Pebble's for loop can't iterate a Kotlin Sequence, which is not a java.lang.Iterable.
    const sequence = {
      raw: "Sequence<Order>",
      name: "Sequence",
      args: [{ raw: "Order", name: "Order", args: [] }],
    }
    expect(model.elementType(sequence)).toBeUndefined()
  })
})

describe("attributes passed in forms the model used to miss", () => {
  const modelOf = (body: string, params = "Model model") =>
    new JavaModel([
      parseJava(
        `package a;\n@Controller\nclass C {\n  @GetMapping("/v")\n  String v(${params}) {\n${body}\n    return "v";\n  }\n}`,
        "/C.java",
      ),
    ])
  const typed = (model: JavaModel, view = "v") =>
    model.attributesForView(view).map((a) => `${a.name}:${a.type.raw}`)

  test("@ModelAttribute(name = …) names the attribute, as Spring's alias of value", () => {
    const model = new JavaModel([
      parseJava(
        'package a;\n@Controller\nclass C {\n  @ModelAttribute(name = "regions")\n  List<Region> all() { return List.of(); }\n  @GetMapping(name = "signupPage", value = "/s")\n  String s(@ModelAttribute(binding = false, name = "signup") Form form) { return "s"; }\n}',
        "/C.java",
      ),
    ])
    expect(typed(model, "s")).toEqual(["regions:List<Region>", "signup:Form"])
    // `name` on a mapping is the mapping's name, not its path.
    const s = parseJava(
      '@Controller\nclass C {\n  @GetMapping(name = "page") String s() { return "s"; }\n}',
      "/C.java",
    ).classes[0].methods[0]
    expect(s.annotations[0].value).toBeUndefined()
  })

  test("a map factory with explicit type arguments gives its keys", () => {
    const model = new JavaModel([
      parseJava(
        'package a;\n@Controller\nclass C {\n  @GetMapping("/a") ModelAndView a() { return new ModelAndView("a", Map.<String, Object>of("n", 1, "s", "x")); }\n  @GetMapping("/b") ModelAndView b() { return new ModelAndView("b", Map.<String, List<Item>>of("items", List.of())); }\n  void c(Context ctx) { ctx.render("c", Map.ofEntries(Map.entry("n", 1), entry("s", "x"))); }\n}',
        "/C.java",
      ),
    ])
    expect(typed(model, "a")).toEqual(["n:Integer", "s:String"])
    expect(typed(model, "b")).toEqual(["items:List<Object>"])
    expect(typed(model, "c")).toEqual(["n:Integer", "s:String"])
  })

  test("a comment before a key keeps the attribute", () => {
    expect(
      typed(
        modelOf(
          '    model.addAttribute(// the user\n        "user", new User());\n    model.addAttribute(/* n */ "n" /* after */, 1);',
        ),
      ),
    ).toEqual(["user:User", "n:Integer"])
    const model = new JavaModel([
      parseJava(
        'package a;\n@Controller\nclass C {\n  @GetMapping("/a") ModelAndView a() { return new ModelAndView("a", Map.of(/* id */ "id", 1, // s\n "s", "x")); }\n  @GetMapping("/b") ModelAndView b() { return new ModelAndView(/* view */ "b", /* name */ "order", new Order()); }\n}',
        "/C.java",
      ),
    ])
    expect(typed(model, "a")).toEqual(["id:Integer", "s:String"])
    expect(typed(model, "b")).toEqual(["order:Order"])
  })

  test("commas and brackets in strings, comments and lambdas don't shift the keys", () => {
    expect(
      typed(
        modelOf(
          '    model.addAllAttributes(Map.of("title", "Hello, (world", "n", 1));\n    model.addAllAttributes(Map.of("odd", items.stream().filter(i -> i > 0).toList(), /* , */ "m", 2));',
        ),
      ),
    ).toEqual(["title:String", "n:Integer", "odd:Object", "m:Integer"])
  })

  test("addAllAttributes and mergeAttributes give the keys of the map they are given", () => {
    expect(typed(modelOf('    model.addAllAttributes(Map.of("a", 1, "b", "x"));'))).toEqual([
      "a:Integer",
      "b:String",
    ])
    expect(
      typed(
        modelOf(
          '    Map<String, Object> extra = Map.of("c", 1);\n    model.mergeAttributes(extra);',
          "ModelMap model",
        ),
      ),
    ).toEqual(["c:Integer"])
    expect(
      typed(
        new JavaModel([
          parseJava(
            'package a;\n@Controller\nclass C {\n  @GetMapping("/m") ModelAndView m() {\n    ModelAndView mav = new ModelAndView("m");\n    mav.addAllObjects(Map.of("d", 2L));\n    return mav;\n  }\n}',
            "/C.java",
          ),
        ]),
        "m",
      ),
    ).toEqual(["d:Long"])
    // A collection gets generated names, which the model doesn't guess.
    expect(typed(modelOf("    model.addAllAttributes(List.of(user, order));"))).toEqual([])
  })

  test("Collections.singletonMap and Guava's ImmutableMap.of give their keys", () => {
    const model = new JavaModel([
      parseJava(
        'package a;\n@Controller\nclass C {\n  @GetMapping("/a") ModelAndView a() { return new ModelAndView("a", Collections.singletonMap("n", 1)); }\n  @GetMapping("/b") ModelAndView b() { return new ModelAndView("b", ImmutableMap.of("s", "x", "t", 2)); }\n}',
        "/C.java",
      ),
    ])
    expect(typed(model, "a")).toEqual(["n:Integer"])
    expect(typed(model, "b")).toEqual(["s:String", "t:Integer"])
  })
})

describe("what follows a map, and Kotlin's `to` in Java", () => {
  const typed = (text: string, view: string) =>
    new JavaModel([parseJava(text, "/C.java")])
      .attributesForView(view)
      .map((a) => `${a.name}:${a.type.raw}`)
  const controller = (...methods: string[]) =>
    `package a;\n@Controller\nclass C {\n${methods.map((m) => `  ${m}\n`).join("")}}`

  test("a name or string `to` among Java's arguments is a key, not Kotlin's pair", () => {
    const text = controller(
      'void r(Context ctx, LocalDate from, LocalDate to) { ctx.render("r", Map.of("from", from, "to", to)); }',
      '@GetMapping("/s") String s(Model model) { model.addAllAttributes(Map.of("to", 1, "k", "go to x")); return "s"; }',
    )
    expect(typed(text, "r")).toEqual(["from:LocalDate", "to:LocalDate"])
    expect(typed(text, "s")).toEqual(["to:Integer", "k:String"])
  })

  test("a copy of a map keeps its keys, and other calls on it give none", () => {
    const text = controller(
      '@GetMapping("/a") ModelAndView a() { return new ModelAndView("a", new HashMap<>(Map.of("n", 1))); }',
      '@GetMapping("/b") ModelAndView b() { return new ModelAndView("b", Map.copyOf(Map.of("n", 1))); }',
      '@GetMapping("/c") ModelAndView c() { return new ModelAndView("c", Map.of("n", 1).entrySet()); }',
      '@GetMapping("/d") ModelAndView d() { return new ModelAndView("d", Map.of("n", Map.of("inner", 1)).get("n")); }',
    )
    expect(typed(text, "a")).toEqual(["n:Integer"])
    expect(typed(text, "b")).toEqual(["n:Integer"])
    expect(typed(text, "c")).toEqual([])
    expect(typed(text, "d")).toEqual([])
  })

  test("putAll adds a map's keys, to a local map or to the model", () => {
    const text = controller(
      '@GetMapping("/a") ModelAndView a() { Map<String, Object> m = new HashMap<>(); m.putAll(Map.of("a", 1)); return new ModelAndView("a", m); }',
      '@GetMapping("/b") String b(ModelMap model) { model.putAll(Map.of("b", 2)); return "b"; }',
    )
    expect(typed(text, "a")).toEqual(["a:Integer"])
    expect(typed(text, "b")).toEqual(["b:Integer"])
  })

  test("a string or number added to a map is arithmetic, not a sum of maps", () => {
    const text = controller(
      '@GetMapping("/a") ModelAndView a(User u) { Map<String, Object> suffix = Map.of("x", 1); return new ModelAndView("a", "a" + suffix, u); }',
      '@GetMapping("/b") ModelAndView b() { Map<String, Object> m = Map.of("x", 1); return new ModelAndView("b", 1 + m); }',
    )
    expect(typed(text, "a")).toEqual([])
    expect(typed(text, "b")).toEqual([])
  })

  test("a local variable with $ in its name gives its type", () => {
    const text = controller(
      '@GetMapping("/u") String u(Model model) { User u$1 = new User(); model.addAttribute("u", u$1); return "u"; }',
    )
    expect(typed(text, "u")).toEqual(["u:User"])
  })

  test("arguments split at commas outside brackets, strings, comments and type arguments", () => {
    const split = (text: string) => {
      const masked = maskJava(text)
      return splitArgs(masked, 0, text.length).map((a) => text.slice(a.start, a.end))
    }
    expect(split('"a, b", /* , */ x')).toEqual(['"a, b"', "x"])
    expect(split("new HashMap<String, Object>(), Map.<K, V>of()")).toEqual([
      "new HashMap<String, Object>()",
      "Map.<K, V>of()",
    ])
    // A `<` after a space is a comparison, even when a `>` follows later.
    expect(split("a < b, c > d")).toEqual(["a < b", "c > d"])
    expect(split("a<b, c>d")).toEqual(["a<b, c>d"])
    expect(split("f(x -> x > 1, y), z")).toEqual(["f(x -> x > 1, y)", "z"])
  })
})

describe("names Spring derives from a type, as Conventions does", () => {
  const typed = (model: JavaModel, view: string) =>
    model.attributesForView(view).map((a) => `${a.name}:${a.type.raw}`)

  test("Java: collections and arrays take the element's name and List, other types their own", () => {
    const model = new JavaModel([
      parseJava(
        [
          "package a;",
          "@Controller",
          "class C {",
          "  @ModelAttribute public List<Category> categoryNav() { return null; }",
          "  @ModelAttribute public Set<? extends Tag> tags() { return null; }",
          "  @ModelAttribute public Product[] featured() { return null; }",
          "  @ModelAttribute public int[] counts() { return null; }",
          "  @ModelAttribute public URL homepage() { return null; }",
          "  @ModelAttribute public SiteSettings settings() { return null; }",
          "  @ModelAttribute public Page<Order> orders() { return null; }",
          "  @ModelAttribute public Mono<Account> account() { return null; }",
          "  @ModelAttribute public Mono<List<Account>> accounts() { return null; }",
          "  @ModelAttribute public Flux<?> anything() { return null; }",
          "  @ModelAttribute public List rawList() { return null; }",
          "  @ModelAttribute public List<?> anyList() { return null; }",
          '  @GetMapping("/v") String v(@ModelAttribute ArrayList<Item> items, @ModelAttribute Form form) { return "v"; }',
          "}",
        ].join("\n"),
        "/C.java",
      ),
    ])
    expect(typed(model, "v")).toEqual([
      "categoryList:List<Category>",
      "tagList:Set<? extends Tag>",
      "productList:Product[]",
      "intList:int[]",
      "URL:URL",
      "siteSettings:SiteSettings",
      "page:Page<Order>",
      "accountMono:Mono<Account>",
      // Spring names a reactive value after its raw class, without looking further in.
      "listMono:Mono<List<Account>>",
      "objectFlux:Flux<?>",
      "itemList:ArrayList<Item>",
      "form:Form",
    ])
  })

  test("Kotlin: the same for Kotlin's collections and arrays", () => {
    const model = new JavaModel([
      parseKotlin(
        [
          "package a",
          "@Controller",
          "class K {",
          "  @ModelAttribute fun genres(): List<Genre> = listOf()",
          "  @ModelAttribute fun tags(): MutableSet<Tag> = mutableSetOf()",
          "  @ModelAttribute fun books(): Array<Book> = arrayOf()",
          "  @ModelAttribute fun counts(): IntArray = intArrayOf()",
          "  @ModelAttribute fun library(): Branch = Branch()",
          "  @ModelAttribute fun anything(): List<*> = listOf<Any>()",
          '  @GetMapping("/v") fun v(@ModelAttribute items: List<Item>) = "v"',
          "}",
        ].join("\n"),
        "/K.kt",
      ),
    ])
    expect(typed(model, "v")).toEqual([
      "genreList:List<Genre>",
      "tagList:MutableSet<Tag>",
      "bookList:Book[]",
      "intList:IntArray",
      "branch:Branch",
      "itemList:List<Item>",
    ])
  })
})

describe("Java text blocks in annotations", () => {
  test("lose their first line break and shared indentation, and keep the closing line's", () => {
    expect(textBlock('"""\n      user"""')).toEqual({ text: "user", offset: 10 })
    expect(textBlock('"""\n    a\n      b\n    """')).toEqual({ text: "a\n  b\n", offset: 8 })
    // Still being typed, with no closing quotes: every line counts for the indentation.
    expect(textBlock('"""\n    ab\n      c')).toEqual({ text: "ab\n  c", offset: 8 })
    // Without a line break after the opening quotes it isn't a text block; it is kept as written.
    expect(textBlock('"""x"""')).toEqual({ text: "x", offset: 3 })
  })
})
