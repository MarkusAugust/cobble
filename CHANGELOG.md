# Changelog

All notable changes to the Pebble Template Support extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2026-12-18

Templates stay readable while you type: an unclosed string, a half-written Kotlin template or
very deep nesting no longer hides the rest of the file. Java and Kotlin sources are read with
tokenizers instead of regular expressions, so far more controllers, model attributes and bean
properties are found, and go to definition lands on the attribute's key. The language server
picks up changed custom tags and new workspace folders straight away.

### Added
- Diagnostic E008 for expressions, tags or string interpolations nested more than 500 levels
  deep.
- Templates get model attributes from more of the ways Java and Kotlin code passes them:
  - `model.addAllAttributes(Map.of("a", 1))`, `mergeAttributes(…)` and `addAllObjects(…)` give
    the map's keys, also when the map is a local variable;
  - `Map.ofEntries(Map.entry("a", 1))`, `Collections.singletonMap`, Guava's `ImmutableMap.of`, and
    copies such as `new HashMap<>(Map.of(…))` and `Map.copyOf(…)` give their keys;
  - in Kotlin, `mapOf(…) + mapOf(…)`, `+ ("k" to v)`, `.plus(…)`, `.toMap()`, `.toMap(dest)`,
    `.toSortedMap()` and `.toMutableMap()` keep or add keys, and so do `m += "k" to v` and
    `m += mapOf(…)` on a local map;
  - `putAll(…)` in a handler gives the map's keys, whatever map it is called on, as `put(…)`
    already does, so `model.putAll(…)` on a `ModelMap` counts and so does `other.putAll(…)`;
  - `new ModelMap("printable", printable)` holds that attribute, along with what
    `.addAttribute(…)`, `.addAllAttributes(…)` or `.mergeAttributes(…)` add to it;
  - a map filled by Java's double-brace initialisation, `new HashMap<>() {{ put("k", v); }}`,
    by Kotlin's `buildMap { put("k", v); this["j"] = w }`, or in `.apply { … }` or
    `.also { it.put(…) }`, gives those keys, also from inside `if`, `else`, `for`, `while`,
    `try`, `switch` and `when` blocks and Java's bare `{ … }` blocks there, but not from lambdas
    or nested maps, and `Pair("k", v)` counts as an entry beside `"k" to v`;
  - in Kotlin, `ModelAndView("v").apply { addObject("k", v) }`, `model.apply { addAttribute(…) }`
    and `with(model) { addAttribute(…) }` add their attributes;
  - named arguments are read, as in Ktor's `PebbleContent(template = "index.peb", model = …)` and
    Javalin's `ctx.render(filePath = "index.peb", model = …)`.

### Changed
- `_context` is offered and highlighted outside macros, where it is the template's context.
  Inside a macro it exists only as a parameter of that name, as in Pebble.

### Fixed
- A tag, string or interpolation left open while typing no longer swallows the rest of the file.
  A tag whose `}}` or `%}` is missing, like `{{ user.` or `{% if a`, ends before the next `{{`,
  `{%` or `{#`, or at the end of its own line when the next one is on a later line. It neither
  opens a block nor declares a variable or an import, and the HTML around it keeps its outline.
  An end tag like `{% endif` closes its block only when no later end tag would. A string whose
  closing quote is missing ends at its tag's `}}` or `%}`, or where its tag ends, when it never
  closes or when the text after its closing quote doesn't read as the rest of an expression, as
  with the HTML in `<p>{{ "abc }}</p><a href="/x">`. So does an interpolation, as in
  `{{ "Hei #{`. The tags after it keep their highlighting, completion, symbols, folding and
  diagnostics. Valid templates parse as before. The one exception is a map whose first key is a
  map written without a space, like `{{"a": 1}: 2}`, which now needs one: `{ {"a": 1}: 2}`. A
  valid string that contains `}}`, `{{` or `{%` also stays whole while the rest of its tag is
  half typed, as in `{{ "}}" | }}`. When the tag's `}}` or `%}` is missing too, the string stays
  whole only when it is on one line, has a `{{` or `{%` before any `}}` or `%}`, and what
  follows it up to the next tag on a later line still reads as an expression, as in
  `{{ "{{" ~ name` with the next tag on the line below. Completion works on every line of a tag
  left open, up to the next tag.
- An `{% if %}` without its `{% endif %}` no longer folds its branches to the end of the file.
- Very deep nesting, such as thousands of `(` or `{% if %}` tags, no longer overflows the stack
  in the language server and leaves the file without any features.
- An emoji or other character outside the Basic Multilingual Plane in an expression is reported
  as one unexpected character instead of two broken halves, and an unexpected character is
  reported once instead of twice. The same goes for other syntax errors the parser used to
  report twice at the same place, such as `{{]`.
- A syntax error at the very end of a file is placed at the end of the text instead of one
  character past it.
- The quick fix that inserts a missing end tag uses the file's own line breaks, so it no longer
  adds a lone `\n` to a file with `\r\n` line endings.
- Changing `pebble.customTags` now reaches the other templates the language server has read,
  so macros, blocks, references and rename across files see the new tags.
- Adding or removing a workspace folder now picks up the templates and Java or Kotlin sources
  in it straight away, instead of after the next change to a source file.
- Saving a Java or Kotlin file no longer makes the language server list every source folder
  again; it only does that when a file is added or deleted.
- A failure while registering for settings changes or reading the workspace folders is logged
  instead of stopping the language server.
- The matching end tag is the first tag suggestion inside an open block, ahead of `else` and
  `elseif`, as the feature list promises.
- Typing `{% verbatim %}` inserts `{% endverbatim %}`, like the other block tags. It was left
  out before.
- Linked editing of block names works in VS Code, with `editor.linkedEditing` on: typing in
  `{% block content %}` changes the name in `{% endblock content %}` too. The word pattern the
  server sent used `\p{L}`, which VS Code reads without the Unicode flag, so no name matched and
  the edit stopped at once. A name written as a string, `{% block "my-block" %}`, now links only
  the text inside its quotes, so typing in it keeps them.
- `new ModelAndView("view", "name", value)` gives the template that attribute.
- A `void` `@ModelAttribute` method that adds to the `Model`, as in a `@ControllerAdvice`, adds
  those attributes, to every template when it is in a `@ControllerAdvice`.
- Strings returned from `@RestController` and `@ResponseBody` handlers are no longer taken for
  template names.
- A class implementing `java.util.function.Function` is no longer taken for a Pebble function.
- Go to definition on a template attribute lands on its key, such as `"order"` in
  `mapOf("order" to order)` or `model.addAttribute("order", order)`, instead of on the call it
  is passed to. A name given in `@ModelAttribute("search")` or `@ModelAttribute(name = "search")`
  leads inside its quotes too; a `@ModelAttribute` method or parameter whose name Spring derives
  from its type leads to the method's or parameter's name. A record component leads to its own
  name instead of the record's.
- Java names with combining marks, such as `café` written as `e` and an accent, keep the mark
  instead of losing it.
- Getters whose property starts with a capital outside A–Z, such as `getÆrlighet()`, give the
  bean property `ærlighet`, and variables, calls and constructors with such names are followed
  when an attribute's type is worked out.
- A string left unclosed in a Java method body ends at its line instead of hiding the rest of
  the method from the attribute and view search.
- A Java file with lone `\r` line breaks no longer turns into one long line comment after its
  first `//`.
- Spring's `path` attribute, as in `@RequestMapping(path = {"/a", "/b"})`, counts as the mapping's
  value.
- Model attributes passed as a map with a comment before a key, as in
  `Map.of(/* id */ "id", id)`, or with explicit type arguments, as in `Map.<String, Object>of(…)`
  or `mapOf<String, List<Item>>(…)`, are found. So are the keys after a comma in a string, as in
  `Map.of("title", "Hi, you", "n", 1)`, or after a lambda's `->`, which used to be shifted or
  lost, and a Java key named `to`, as in `Map.of("from", from, "to", to)`.
- A Kotlin pair written without a space before `to`, as in `mapOf("a"to 1)`, gives its key.
- An unnamed `@ModelAttribute` method or parameter gets the name Spring gives it: a
  `List<Category>` or a `Category[]` is `categoryList` instead of `list`, a `Mono<Account>` is
  `accountMono` (and a `Mono<List<Account>>` is `listMono`, as Spring takes only the outer class),
  and a type such as `URL` keeps its capitals. A collection whose element type isn't written,
  such as a raw `List`, `List<?>` or Kotlin's `List<*>`, is left out, since only its value tells
  Spring the name.
- `@ModelAttribute(name = "signup")` names the attribute `signup`, as Spring reads it, instead of
  naming it after the type.
- In a Kotlin file with lone `\r` line breaks, an attribute set from a variable, as in
  `model["qa"] = v0`, gets the variable's type instead of `Object`.
- A Kotlin local declared with its type and set later, as in `val u: User` and then `u = User()`,
  gives an attribute set from it the type `User` instead of `val`.
- A name given as a Java text block, as in `@ModelAttribute("""` and `user"""` on the next line,
  is `user`, without the line break and indentation before it.
- An attribute set from a loop variable, as in `for (var u : users)` in Java or `for (u in users)`
  in Kotlin, gets the element type of what the loop goes over, `User` for a `List<User>`.
- A statement such as `case u:`, `yield u;`, `assert u …` or `do u = next();` is no longer taken
  for a declaration of `u` whose type is `case`, `yield`, `assert` or `do`.
- The type of a local variable whose name holds a `$`, such as `u$1`, is found.
- A method that adds thousands of attributes, or passes one map many times, and a view rendered
  by thousands of controllers, are read in time that grows in proportion to their number, as
  long as the values are not local variables or fields, whose types are still looked up one at a
  time. A map added to itself, as in `m += m`, no longer grows with each addition, which could
  stop the Java model from loading.
- Kotlin's `MutableList`, `MutableSet`, `MutableCollection` and `MutableIterable` give the element
  type in a `for` loop, like `List` does.
- Java sources are read with a small tokenizer instead of regular expressions, so controllers,
  model attributes and bean properties are found in more code:
  - class annotations with array arguments, such as `@RequestMapping({"/a", "/b"})`, are kept,
    so the controller is no longer missed;
  - fields initialized with a call or a constructor, such as `= new ArrayList<>()`, are no longer
    dropped, and `@Size(min = 1)` no longer turns into a field called `min`;
  - generic methods, wildcards, varargs of arrays, `int a[]`, `sealed … permits`, interface
    `default` methods, `@interface` types, type annotations such as `String @NonNull []`,
    comments inside declarations, enum constants with bodies, anonymous classes, lambdas and
    initializers such as `new HashMap<String, List<String>>()` are read correctly.
- Kotlin sources are read the same way, with a tokenizer that knows Kotlin's strings and
  comments:
  - a string template with quotes or braces, such as `"${user["name"]}"`, a raw string with
    `{` or `"` in it, or a nested `/* /* */ */` comment no longer hides or invents properties
    and functions after it;
  - go to definition on a template attribute from an expression function, such as
    `fun item() = ModelAndView("shop/item", mapOf("product" to p))`, lands on the code instead
    of 7 characters past it;
  - a property declared as `val name: String by lazy { … }` gets the type `String` instead of
    `String by lazy`, and an initializer over several lines is read whole instead of up to the
    first line break;
  - companion objects, enum entries with bodies, backtick names, generic extension receivers,
    `vararg`, nullable and function types, projections, `@field:` and `@[…]` annotations, and
    `value = [...]` and `path = [...]` arguments, and names with combining marks are read
    correctly;
  - a property whose type is not written yet (`val name:`) no longer takes the declaration on
    the next line as its type;
  - a string template still being typed, such as `"x ${user.` saved with autosave, no longer
    hides the properties and functions after it.
- Highlighting of variables and macro parameters keeps up with long templates. It used to take
  time that grew with the square of the template's length: a chain of 20,000
  `{% elseif b %}` tags took 2 seconds and now takes under 10 ms. Find references to a `set`
  variable used many times, the quick fixes for a file with many wrong `{% endblock name %}`
  tags, and most features in tags nested hundreds of levels deep were slow in the same way.
  So were the usage counts on a file with 2,000 macros, which took 5 seconds, find references
  to a macro from a template that imports its file thousands of times, and the code lenses and
  block references of a template that a thousand others extend.
- Variables follow Pebble's scoping rules, so go to definition, references, rename, completion,
  hover and highlighting agree with what Pebble does:
  - a for loop's iterable is read before the loop's variable exists, so in
    `{% for row in rows %}{% for row in row.cells %}` the second `row` is the outer loop's, and
    completion after `row.` in the inner loop offers the outer row's properties;
  - a macro sees only its parameters and the variables it sets itself, not the template's
    variables, `import … as` aliases or Spring's and the controller's variables, and `_context`
    only when a parameter has that name; a parameter's default sees the parameters before it.
    `alias.macro()` calls inside a macro through the template's alias are no longer highlighted
    or listed as references;
  - several `set`s of one name in one scope are one variable, so references and rename cover
    `{% set total = 0 %}`, every `{% set total = total + v %}` and every use, including a use
    early in a loop body that reads, on the next round, what a later `set` in the body wrote;
  - only for loops, macros and embeds have scopes: a `set` in an `if` or a `block` writes to the
    scope around it, and one in a loop body or an embed changes a variable that exists outside
    it, while a new name stays in the loop or the embed;
  - an alias imported in a loop, a macro or an embed is visible only there, from the import on,
    and in a loop also before the import on the next round;
  - in a template that extends another, blocks see all its top-level `set`s, and `set`s in a
    top-level `if`, `for` or `filter` never run, since Pebble runs only the top-level `set`s and
    imports of such a template.

## [1.0.3] - 2026-10-05

### Changed
- A new extension icon: a wet cobblestone with `{%` carved into it, in the colours of the
  Cobble site.

## [1.0.2] - 2026-10-05

### Added
- `THIRD_PARTY_NOTICES.md` with the MIT License of the bundled Datastar grammar, shipped in the
  extension package.

### Changed
- The README shows a screenshot and a short recording of the extension at work.

### Fixed
- A Pebble filter, function or test registered in an extension's `getFilters()`, `getFunctions()`
  or `getTests()` is no longer also listed under a name derived from its class name when its
  source file is read before the extension's.
- Picking a tag from the completion list inside an auto-closed `{%%}` no longer produces
  `{%if condition %} … {% endif%}`. Tag completions add the spaces next to the delimiters, and a
  closing `%}` when none follows yet.

## [1.0.1] - 2026-09-26

### Changed
- Marketplace display name is now "Cobble – Pebble Templates". The extension ID is unchanged.

## [1.0.0] - 2026-09-26

Ground-up rewrite as a language server. The project now lives at https://github.com/MarkusAugust/cobble.

### Added
- Dedicated `pebble` language for `.peb` and `.pebble` files, built on the HTML grammar, with HTML
  tag and attribute completion, hover, folding and symbols delegated to the HTML language service.
- Complete TextMate grammar for Pebble 4.1: every tag, filter, function (including the Spring
  extension) and test, all operators, literals, string interpolation, whitespace control and
  `verbatim`, with distinct scopes for template names, block names, macro parameters and custom
  versus built-in filters.
- Language server with completion (tags with the matching end tag first, filters, functions,
  tests, operators, loop variables, variables in scope, local and imported macros, block names,
  template names, named arguments, escape strategies), hover documentation, signature help,
  diagnostics, document symbols, folding and go to definition (templates, blocks through the
  `extends` chain, `parent()`, macros, variables).
- Diagnostics for unclosed delimiters and tags, mismatched `endblock` names, stray end tags,
  expression syntax errors, invalid `embed` bodies, unknown filters/tests/functions, `loop`
  outside `for`, `parent()` outside `block` and missing templates.
- Settings for template roots and suffixes, custom filters/functions/tests/tags, the Spring
  extension, diagnostic severities and HTML behaviour.
- Command **Pebble: Enable Datastar support for Pebble files** and a one-time prompt that adds
  `pebble` to `datastar.enabledLanguages`.
- Snippets for every tag, plus `ifelse`, `forelse`, `includewith` and `parent`.
- Auto-closing tags, linked editing of block names, quick fixes (insert end tag, fix `endblock`
  name, create missing template, declare custom entries), find references and rename for blocks,
  macros and variables, CodeLens (extends, overrides, usages), inlay hints, document links,
  workspace symbols and semantic highlighting.
- Java and Kotlin awareness: typed model attributes and bean properties from Spring MVC (Java and
  Kotlin), Ktor, Javalin and plain Pebble code; hover with types; go to definition into the
  sources; filters, functions and tests discovered from extension classes.
- Datastar attribute highlighting in `.peb` files via a vendored copy of the Datastar grammar.
- Grammar snapshot and assertion tests that load the real HTML grammar and the Datastar injection
  grammar, unit tests for the core, and integration tests in a real VS Code instance, including a
  suite that runs with the Datastar extension installed.

### Changed
- Build with esbuild; bun runs scripts and unit tests. Minimum VS Code version is 1.91.
- Snippet prefixes no longer include `{{` or `{#` (they conflicted with auto-closing pairs).

### Removed
- The previous in-process completion provider; IntelliSense now comes from the language server.

## Earlier versions

Versions up to 0.3.3 were developed at https://github.com/MarkusAugust/pebble-vscode.

## [0.3.3] - 2025-11-26

### Fixed
- Replaced deprecated `substr` method with `substring`

### Added
- Filter completion tests to ensure quality
- Snippets category in package.json

## [0.3.2] - 2025-11-26

### Added
- Semantic versioning workflow with git tags
- Version scripts for patch, minor, and major releases
- Proper changelog documentation

### Changed
- Improved development workflow with structured versioning

## [0.3.1] - 2025-11-26

### Added
- Comprehensive test suite for completion provider
- Critical test for expression operator completion
- Tests now run before publishing (prepublish script)

### Fixed
- Operator completion now works in `{{ }}` expressions (major fix!)
- Fixed snippet auto-closing conflicts by updating prefixes

### Changed
- Updated README with accurate snippet documentation
- Improved Usage section with clearer instructions
- Enhanced IntelliSense description

## [0.3.0] - Previous

### Added
- Enhanced completion provider with operators and functions
- Improved syntax highlighting
- Better snippet support

## [0.2.x] - Earlier versions

### Added
- Initial Pebble template support
- Basic syntax highlighting
- Core snippet functionality