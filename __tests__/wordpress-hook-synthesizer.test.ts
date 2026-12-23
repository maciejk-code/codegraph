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
      'go -[acme_go]-> gone', 'go -[acme_later]-> later', 'go -[acme_order_paid]-> paid', 'go -[acme_saved_*]-> other',
      'go -[h_closure]-> with_closure', 'go -[h_loader]-> styles', 'go -[h_single]-> single', 'go -[h_var]-> with_variable',
    ]);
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
