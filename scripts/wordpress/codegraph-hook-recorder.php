<?php
/**
 * Plugin Name: CodeGraph hook recorder (development only)
 * Description: Records which code fires each hook and what WordPress then runs, for CodeGraph to link.
 *
 * Put this file in wp-content/mu-plugins/ of a DEVELOPMENT site and add to wp-config.php:
 *
 *     define( 'CODEGRAPH_WP_HOOKS', '/path/to/project/.codegraph-wp-hooks.jsonl' );
 *
 * The path is the project root, as this PHP sees it. Use the site, run its
 * tests or WP-CLI commands, then run `codegraph index`. Without the constant
 * the plugin does nothing. It records names and places in the code, never the
 * values passed to a hook.
 */

if ( defined( 'ABSPATH' ) && defined( 'CODEGRAPH_WP_HOOKS' ) && ! class_exists( 'CodeGraph_Hook_Recorder', false ) ) {

	final class CodeGraph_Hook_Recorder {
		private const FIRES = array( 'do_action', 'apply_filters', 'do_action_ref_array', 'apply_filters_ref_array', 'do_action_deprecated', 'apply_filters_deprecated' );

		private string $root;
		/** @var array<string, true> Pairs seen in this request. */
		private array $seen = array();
		/** @var array<string, array|null> */
		private array $callbacks = array();
		/** @var array<string, string[]> */
		private array $lines = array();

		public function __construct( private string $out ) {
			$this->root = rtrim( (string) realpath( dirname( $out ) ), '/' ) . '/';
			add_action( 'all', array( $this, 'fired' ) );
			register_shutdown_function( array( $this, 'save' ) );
		}

		public function fired( $hook ): void {
			global $wp_filter;
			if ( ! is_string( $hook ) || empty( $wp_filter[ $hook ]->callbacks ) ) {
				return;
			}
			$from = $this->firing();
			if ( null === $from ) {
				return;
			}
			foreach ( $wp_filter[ $hook ]->callbacks as $at_priority ) {
				foreach ( $at_priority as $callback ) {
					$to = $this->describe( $callback['function'] );
					if ( null !== $to ) {
						$this->seen[ json_encode( array( 'hook' => $hook, 'from' => $from, 'to' => $to ), JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE ) ] = true;
					}
				}
			}
		}

		/** Where the hook being fired is fired from. */
		private function firing(): ?array {
			$trace = debug_backtrace( DEBUG_BACKTRACE_IGNORE_ARGS, 12 );
			foreach ( $trace as $i => $frame ) {
				if ( isset( $frame['class'] ) || ! in_array( $frame['function'], self::FIRES, true ) ) {
					continue;
				}
				// do_action_deprecated() fires through do_action_ref_array(): the outer one is the caller's.
				while ( isset( $trace[ $i + 1 ] ) && ! isset( $trace[ $i + 1 ]['class'] ) && in_array( $trace[ $i + 1 ]['function'], self::FIRES, true ) ) {
					$frame = $trace[ ++$i ];
				}
				if ( ! isset( $frame['file'], $frame['line'] ) ) {
					return null;
				}
				$in = $trace[ $i + 1 ] ?? array();
				$fn = $in['function'] ?? '';
				if ( in_array( $fn, array( '', 'include', 'include_once', 'require', 'require_once' ), true ) || false !== strpos( $fn, '{closure' ) ) {
					$fn = null;
				} elseif ( isset( $in['class'] ) ) {
					$fn = $in['class'] . '::' . $fn;
				}
				return $this->place( $frame['file'], $frame['line'], $fn );
			}
			return null;
		}

		private function describe( $callback ): ?array {
			$key = is_string( $callback ) ? $callback : ( is_array( $callback )
				? ( is_object( $callback[0] ) ? get_class( $callback[0] ) : $callback[0] ) . '::' . $callback[1]
				: null );
			if ( null !== $key && array_key_exists( $key, $this->callbacks ) ) {
				return $this->callbacks[ $key ];
			}
			try {
				if ( $callback instanceof Closure ) {
					$ref = new ReflectionFunction( $callback );
				} elseif ( is_array( $callback ) ) {
					$ref = new ReflectionMethod( $callback[0], preg_replace( '/^parent::/', '', $callback[1] ) );
				} elseif ( is_object( $callback ) ) {
					$ref = new ReflectionMethod( $callback, '__invoke' );
				} elseif ( strpos( $callback, '::' ) ) {
					$ref = new ReflectionMethod( ...explode( '::', $callback, 2 ) );
				} else {
					$ref = new ReflectionFunction( $callback );
				}
				$name  = $ref->getName();
				$scope = $ref instanceof ReflectionMethod ? $ref->getDeclaringClass() : $ref->getClosureScopeClass();
				if ( false !== strpos( $name, '{closure' ) ) {
					$name = null;
				} elseif ( null !== $scope ) {
					$name = $scope->getName() . '::' . $name; // A method, first-class callables included.
				}
				$place = $ref->getFileName() ? $this->place( $ref->getFileName(), $ref->getStartLine(), $name ) : null;
			} catch ( Throwable $e ) {
				$place = null; // Not callable, or reached through __call().
			}
			if ( null !== $key ) {
				$this->callbacks[ $key ] = $place;
			}
			return $place;
		}

		private function place( string $file, int $line, ?string $fn ): ?array {
			$real = realpath( $file );
			if ( false === $real || 0 !== strpos( $real, $this->root ) || __FILE__ === $real ) {
				return null;
			}
			$place = array( 'file' => substr( $real, strlen( $this->root ) ), 'line' => $line );
			if ( null !== $fn ) {
				return $place + array( 'fn' => $fn );
			}
			$this->lines[ $real ] ??= file( $real, FILE_IGNORE_NEW_LINES ) ?: array();
			return $place + array( 'text' => trim( $this->lines[ $real ][ $line - 1 ] ?? '' ) );
		}

		public function save(): void {
			$file = $this->seen ? @fopen( $this->out, 'c+' ) : false;
			if ( ! $file ) {
				return;
			}
			if ( flock( $file, LOCK_EX ) ) {
				while ( false !== ( $row = fgets( $file ) ) ) {
					unset( $this->seen[ rtrim( $row, "\n" ) ] );
				}
				fseek( $file, 0, SEEK_END );
				if ( $this->seen ) {
					fwrite( $file, implode( "\n", array_keys( $this->seen ) ) . "\n" );
				}
				flock( $file, LOCK_UN );
			}
			fclose( $file );
		}
	}

	new CodeGraph_Hook_Recorder( CODEGRAPH_WP_HOOKS );
}
