import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

describe('WordPress hooks', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-hooks-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const write = (rel: string, body: string) => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  const hooks = (cg: CodeGraph): string[] =>
    ((cg as any).db.db.prepare(
      `SELECT s.name src, t.name tgt, json_extract(e.metadata, '$.event') hook
       FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
       WHERE json_extract(e.metadata, '$.synthesizedBy') = 'wordpress-hook'`,
    ).all() as { src: string; tgt: string; hook: string }[])
      .map((r) => `${r.src} -[${r.hook}]-> ${r.tgt}`).sort();
  const load = async (): Promise<string[]> => {
    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const out = hooks(cg);
    cg.close?.();
    return out;
  };

  it('links the firing function to callbacks in another plugin, in each way of naming one', async () => {
    write('a/a.php', `<?php
function fire_all() {
  do_action( 'h_string', 1 );
  $x = apply_filters( 'h_this', 'v' );
  \\do_action( 'h_static' ); do_action( 'h_class' ); do_action( 'h_obj' ); do_action( 'h_parent' ); do_action( 'h_fcc' );
  do_action_ref_array( 'h_qualified', array( 1 ) );
}`);
    write('b/b.php', `<?php
function on_string( $a ) {}
class B_Base { public function inherited() {} }
class B_Hooks extends B_Base {
  public function __construct() {
    add_filter( 'h_this', array( $this, 'on_this' ), 10, 2 );
    add_action( 'h_static', [ self::class, 'on_static' ] );
    add_action( 'h_parent', [ $this, 'inherited' ] );
    add_action( 'h_fcc', $this->on_fcc( ... ) );
  }
  public function on_this( $v ) { return $v; }
  public static function on_static() {}
  public static function on_class() {}
  public function on_obj() {}
  public function on_fcc() {}
  public static function on_qualified() {}
}
add_action( 'h_string', 'on_string' );
add_action( 'h_class', array( 'B_Hooks', 'on_class' ) );
add_action( 'h_qualified', 'B_Hooks::on_qualified' );
$obj = new B_Hooks();
add_action( 'h_obj', array( $obj, 'on_obj' ) );`);
    expect(await load()).toEqual([
      'fire_all -[h_class]-> on_class', 'fire_all -[h_fcc]-> on_fcc', 'fire_all -[h_obj]-> on_obj',
      'fire_all -[h_parent]-> inherited', 'fire_all -[h_qualified]-> on_qualified', 'fire_all -[h_static]-> on_static',
      'fire_all -[h_string]-> on_string', 'fire_all -[h_this]-> on_this',
    ]);
  });

  it('reads a namespaced callback, a hook named by a constant, cron and a template file', async () => {
    write('a.php', `<?php
namespace Acme\\Site;
class Hooks { const SAVED = 'acme_saved'; }
function boot() {}
function saved() {}
function cron() {}
add_action( 'acme_tpl', __NAMESPACE__ . '\\\\boot' );
add_action( Hooks::SAVED, 'Acme\\\\Site\\\\saved' );
add_action( 'acme_cron', 'Acme\\\\Site\\\\cron' );
function save() { do_action( Hooks::SAVED ); wp_schedule_event( time(), 'daily', 'acme_cron' ); }`);
    write('single.php', `<div><?php do_action( 'acme_tpl' ); ?></div>`);
    expect(await load()).toEqual([
      'save -[acme_cron]-> cron', 'save -[acme_saved]-> saved', 'single.php -[acme_tpl]-> boot',
    ]);
  });

  it('links nothing it cannot tell: other names, comments, methods of that name, ambiguous functions', async () => {
    write('a.php', `<?php
function fire( $o, $t ) {
  do_action( 'other' ); do_action( $t ); do_action( "x_{$t}" ); $o->do_action( 'h' );
  // do_action( 'h' );
  do_action( 'dup' ); do_action( 'unknown_obj' );
}
function cb() {}
add_action( 'h', 'cb' ); add_action( 'x_y', 'cb' ); add_action( 'dup', 'twice' );
add_action( 'unknown_obj', array( $someone, 'run' ) );`);
    write('b.php', `<?php function twice() {} class R { function run() {} }`);
    write('c.php', `<?php function twice() {}`);
    expect(await load()).toEqual([]);
  });

  it('reads closures, callbacks held in a variable, and hook names that are joined or partly known', async () => {
    write('a.php', `<?php
class Fire {
  const PRE = 'acme_order_';
  private $later = 'acme_later';
  public function go( $type ) {
    do_action( 'h_closure' ); do_action( 'h_var' ); do_action( 'h_loader' ); do_action( 'h_single' );
    do_action( self::PRE . 'paid' ); do_action( $this->later ); do_action( "acme_saved_{$type}" ); do_action( 'acme_wide_' . $type ); do_action( 'acme_' . __FUNCTION__ );
  }
}`);
    write('b.php', `<?php
function with_closure() { add_action( 'h_closure', function () { echo 1; } ); }
function with_variable() { $cb = static fn() => 2; add_action( 'h_var', $cb ); }
function paid() {} function later() {} function saved_post() {} function other() {}
class Admin { public function styles() {} public static function instance() {} public function single() {} }
function boot( $loader ) { $admin = new Admin(); $loader->add_action( 'h_loader', $admin, 'styles' ); }
add_action( 'h_single', [ Admin::instance(), 'single' ] );
add_action( 'acme_order_paid', 'paid' ); add_action( 'acme_later', 'later' );
add_action( 'acme_saved_post', 'saved_post' ); add_action( 'acme_other', 'other' );
add_action( 'acme_wide_1', 'other' ); add_action( 'acme_go', 'gone' ); function gone() {}
function same( $t ) { add_action( "acme_saved_{$t}", 'other' ); }`);
    expect(await load()).toEqual([
      'go -[acme_go]-> gone', 'go -[acme_later]-> later', 'go -[acme_order_paid]-> paid', 'go -[acme_saved_*]-> other', 'go -[acme_saved_post]-> saved_post',
      'go -[h_closure]-> with_closure', 'go -[h_loader]-> styles', 'go -[h_single]-> single', 'go -[h_var]-> with_variable',
    ]);
  });

  it('works a name out: properties up and down the classes, lists, methods, parameters, current_filter()', async () => {
    write('a.php', `<?php
abstract class Page {
  protected $id = '';
  protected $hooks = array();
  public function show() { do_action( 'page_show_' . $this->id ); }
  public function save( $v ) { return apply_filters( $this->prefix() . 'save', $v ); }
  protected function prefix() { return 'page_'; }
  public function listen() { $names = array_keys( $this->hooks ); array_walk( $names, array( $this, 'one' ) ); }
  public function one( $name ) { add_action( $name, array( $this, 'heard' ) ); }
  public function heard() { $f = current_filter(); do_action( $f . '_done' ); }
}
class Shop_Page extends Page {
  protected $hooks = array( 'shop_opened' => 'old_a', 'shop_closed' => 'old_b' );
  public function __construct() { $this->id = 'shop'; }
  protected function prefix() { return 'shop_page_'; }
}
class Mail {
  private static $instance;
  public static function init() {
    self::$instance = new self();
    foreach ( apply_filters( 'mail_hooks', array( 'shop_opened', 'paid' ) ) as $hook ) { add_action( $hook, array( self::$instance, 'queue' ) ); }
  }
  public function queue() {}
}
function open_shop() { do_action( 'shop_opened' ); }
function pay() { do_action( 'paid' ); }`);
    write('b.php', `<?php
function shown() {} function saved() {} function done() {}
add_action( 'page_show_shop', 'shown' ); add_filter( 'shop_page_save', 'saved' ); add_action( 'shop_opened_done', 'done' );`);
    expect(await load()).toEqual([
      'heard -[shop_opened_done]-> done', 'open_shop -[shop_opened]-> heard', 'open_shop -[shop_opened]-> queue',
      'pay -[paid]-> queue', 'save -[shop_page_save]-> saved', 'show -[page_show_shop]-> shown',
    ]);
  });

  it('runs the method of the class $this is, each class on its own hooks', async () => {
    write('a.php', `<?php
abstract class Tab {
  protected $id = '';
  public function __construct() { add_action( 'tab_' . $this->id, array( $this, 'output' ) ); }
  public function output() {}
}
class Tax_Tab extends Tab { public function __construct() { $this->id = 'tax'; parent::__construct(); } public function output() { tax(); } }
class Mail_Tab extends Tab { protected $id = 'mail'; public function output() { mail_out(); } }
class Plain_Tab extends Tab { protected $id = 'plain'; }
function tax_page() { do_action( 'tab_tax' ); }
function mail_page() { do_action( 'tab_mail' ); }
function plain_page() { do_action( 'tab_plain' ); }`);
    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const rows = (cg as any).db.db.prepare(
      `SELECT s.name src, t.qualified_name tgt FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
       WHERE json_extract(e.metadata, '$.synthesizedBy') = 'wordpress-hook' AND e.metadata NOT LIKE '%dynamic%' ORDER BY s.name, t.qualified_name`,
    ).all() as { src: string; tgt: string }[];
    cg.close?.();
    const got = rows.map((r) => `${r.src} -> ${r.tgt}`);
    expect(got).toContain('tax_page -> Tax_Tab::output');
    expect(got).toContain('mail_page -> Mail_Tab::output');
    expect(got).toContain('plain_page -> Tab::output');
    expect(got).not.toContain('tax_page -> Tab::output');
    expect(got).not.toContain('tax_page -> Mail_Tab::output');
    expect(got).not.toContain('mail_page -> Tax_Tab::output');
  });

  it('keeps classes of one name in different namespaces apart', async () => {
    write('base.php', `<?php\nnamespace A;\nabstract class Rest {\n  protected $type = '';\n  public function send() { do_action( "rest_{$this->type}_sent" ); }\n}`);
    write('items.php', `<?php\nnamespace A\\Items;\nclass Controller extends \\A\\Rest {\n  protected $type = 'item';\n  public function own() { do_action( "own_{$this->type}_sent" ); }\n}`);
    write('orders.php', `<?php\nnamespace A\\Orders;\nclass Controller extends \\A\\Rest {\n  protected $type = 'order';\n}`);
    write('hooks.php', `<?php\nfunction item() {}\nfunction order() {}\nfunction wrong() {}\nadd_action( 'rest_item_sent', 'item' );\nadd_action( 'rest_order_sent', 'order' );\nadd_action( 'own_order_sent', 'wrong' );`);
    expect(await load()).toEqual(['send -[rest_item_sent]-> item', 'send -[rest_order_sent]-> order']);
  });

  it('pairs each hook of a list with its own callback', async () => {
    write('a.php', `<?php
class Ajax {
  public static function init() {
    foreach ( array( 'add', 'remove' ) as $event ) { add_action( 'ajax_' . $event, array( __CLASS__, $event ) ); }
    foreach ( [ 'opened' => 'on_open', 'closed' => 'on_close' ] as $hook => $method ) { add_action( $hook, [ __CLASS__, $method ] ); }
  }
  public static function add() {} public static function remove() {} public static function on_open() {} public static function on_close() {}
}
function f_add() { do_action( 'ajax_add' ); }
function f_remove() { do_action( 'ajax_remove' ); }
function f_open() { do_action( 'opened' ); }
function f_close() { do_action( 'closed' ); }`);
    expect(await load()).toEqual([
      'f_add -[ajax_add]-> add', 'f_close -[closed]-> on_close', 'f_open -[opened]-> on_open', 'f_remove -[ajax_remove]-> remove',
    ]);
  });

  it('links what registers a callback to it, on a hook only WordPress fires', async () => {
    write('a.php', `<?php\nnamespace Acme;\nfunction boot() {}\nfunction helped() {}\nfunction setup() {\n  $n = function ( $f ) { return __NAMESPACE__ . "\\\\$f"; };\n  add_action( 'init', __NAMESPACE__ . '\\boot' );\n  add_action( 'init', $n( 'helped' ) );\n}`);
    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const rows = (cg as any).db.db.prepare(
      `SELECT s.name src, t.name tgt, e.kind FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
       WHERE json_extract(e.metadata, '$.synthesizedBy') = 'wordpress-registration' ORDER BY t.name`,
    ).all() as { src: string; tgt: string; kind: string }[];
    cg.close?.();
    expect(rows.map((r) => `${r.src} ${r.kind} ${r.tgt}`)).toEqual(['setup references boot', 'setup references helped']);
  });

  it('reads subscriber lists, a wrapper around add_filter, a name appended to, and one set in a branch', async () => {
    write('a.php', `<?php
class Sub { public static function get_subscribed_events() { return array( 'sub_one' => 'one', 'sub_two' => array( 'two', 5 ), 'sub_three' => array( array( 'three', 1 ), array( 'four', 2 ) ) ); }
  public function one() {} public function two() {} public function three() {} public function four() {} }
abstract class Field { public $name = ''; public function __construct() { $this->on( 'load', array( $this, 'load' ) ); }
  public function on( $tag = '', $cb = '' ) { $tag .= '/type=' . $this->name; add_filter( $tag, $cb ); } }
class Text_Field extends Field { public $name = 'text'; public function load() {} }
function wrap( $hook = '', $cb = null ) { add_action( $hook, $cb ); }
function wrapped() {} function int_cb() {} function text_cb() {}
add_filter( 'count_int', 'int_cb' ); add_filter( 'count_text', 'text_cb' );`);
    write('b.php', `<?php
wrap( 'wrapped_hook', 'wrapped' );
function fire( $int ) {
  do_action( 'sub_one' ); do_action( 'sub_two' ); do_action( 'sub_three' ); do_action( 'load/type=text' ); do_action( 'wrapped_hook' );
  $f = 'count_text';
  if ( $int ) { $f = 'count_int'; }
  apply_filters( $f, 1 );
}`);
    expect(await load()).toEqual([
      'fire -[count_int]-> int_cb', 'fire -[count_text]-> text_cb', 'fire -[load/type=text]-> load', 'fire -[sub_one]-> one',
      'fire -[sub_three]-> four', 'fire -[sub_three]-> three', 'fire -[sub_two]-> two', 'fire -[wrapped_hook]-> wrapped',
    ]);
  });

  it('gives a hook fired by its whole name to no pattern, and the others to the most specific one', async () => {
    write('a.php', `<?php
function wide( $x ) { do_action( 'acme_item_' . $x ); }
function narrow( $x ) { do_action( 'acme_item_sold_' . $x ); }
function named() { do_action( 'acme_item_named' ); }`);
    write('b.php', `<?php
function a() {} function b() {} function c() {}
add_action( 'acme_item_named', 'a' ); add_action( 'acme_item_sold_out', 'b' ); add_action( 'acme_item_new', 'c' );`);
    expect(await load()).toEqual(['named -[acme_item_named]-> a', 'narrow -[acme_item_sold_out]-> b', 'wide -[acme_item_new]-> c']);
  });

  it('adds what a recording of a running site saw, by name, or by line text for a closure that moved', async () => {
    write('a.php', `<?php\n\n\nfunction fire( $h ) { do_action( $h ); }`);
    write('b.php', `<?php\n\nclass B { function run() {} }\nfunction reg() {\n  hook( function () { echo 'x'; } );\n}`);
    const from = { file: 'a.php', line: 2, fn: 'fire' };
    write('.codegraph-wp-hooks.jsonl', [
      JSON.stringify({ hook: 'one', from, to: { file: 'b.php', line: 1, fn: 'Acme\\B::run' } }),
      JSON.stringify({ hook: 'two', from, to: { file: 'b.php', line: 2, text: "hook( function () { echo 'x'; } );" } }),
      JSON.stringify({ hook: 'gone', from, to: { file: 'b.php', line: 2, text: 'no longer there' } }),
      JSON.stringify({ hook: 'gone', from, to: { file: 'none.php', line: 2, fn: 'x' } }),
      '{ cut sh',
    ].join('\n'));
    expect(await load()).toEqual(['fire -[one]-> run', 'fire -[two]-> reg']);
  });

  it('follows an edit to the registering plugin alone', async () => {
    write('a.php', `<?php function fire() { do_action( 'h' ); }`);
    write('b.php', `<?php function one() {} function two() {} add_action( 'h', 'one' );`);
    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    expect(hooks(cg)).toEqual(['fire -[h]-> one']);
    write('b.php', `<?php function one() {} function two() {} add_action( 'h', 'two' );`);
    await cg.sync();
    expect(hooks(cg)).toEqual(['fire -[h]-> two']);
    write('b.php', `<?php function one() {} function two() {}`);
    await cg.sync();
    expect(hooks(cg)).toEqual([]);
    cg.close?.();
  });
});
