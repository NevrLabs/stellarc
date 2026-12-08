// Submodule imports only: the package barrel re-exports NodeSdk/WebSdk,
// which statically import @opentelemetry/sdk-trace-node/-web — optional
// peers the pinned lockfile does not install — and would make this module
// unimportable.
import * as OtelLogger from "@effect/opentelemetry/OtelLogger";
import * as OtelMetrics from "@effect/opentelemetry/OtelMetrics";
import * as OtelTracer from "@effect/opentelemetry/OtelTracer";
import * as Resource from "@effect/opentelemetry/Resource";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import type { LogRecordProcessor } from "@opentelemetry/sdk-logs";
import {
	BatchLogRecordProcessor,
	InMemoryLogRecordExporter,
	SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import type { MetricReader } from "@opentelemetry/sdk-metrics";
import {
	AggregationTemporality,
	InMemoryMetricExporter,
	PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import type { SpanProcessor } from "@opentelemetry/sdk-trace";
import {
	BatchSpanProcessor,
	InMemorySpanExporter,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { Effect, Layer } from "effect";

/** Attribute map type of the otel Resource the SDK layers consume. */
type ResourceAttributes = Parameters<
	typeof Resource.configToAttributes
>[0]["attributes"];

const bootGeneration = crypto.randomUUID();
const resource = (
	serviceName: string,
): Parameters<typeof Resource.configToAttributes>[0] => ({
	serviceName,
	serviceVersion: process.env.SERVICE_VERSION ?? "unknown",
	attributes: {
		"deployment.environment":
			process.env.DEPLOYMENT_ENVIRONMENT ?? "development",
		"stellarc.boot_generation": bootGeneration,
	} as ResourceAttributes,
});

/**
 * NodeSdk-equivalent composition, rebuilt from @effect/opentelemetry parts.
 *
 * @effect/opentelemetry's NodeSdk.layer became importable under the pinned
 * lockfile once the 4.2.x suite moved to the OTel v3 train (its TracerProvider
 * now comes from @opentelemetry/sdk-trace, which ships the node platform
 * pieces itself, instead of the uninstalled sdk-trace-node optional peer).
 * The composition stays regardless: TelemetryTest hands the in-memory
 * exporters/processors straight to the integration suites, which NodeSdk's
 * own config surface does not expose — and it pins the exact wiring: same
 * layers, same flush-then-shutdown semantics.
 */
const sdkLayer = (config: {
	resource: Parameters<typeof Resource.configToAttributes>[0];
	spanProcessor?: SpanProcessor | ReadonlyArray<SpanProcessor>;
	metricReader?: MetricReader | ReadonlyArray<MetricReader>;
	metricTemporality?: OtelMetrics.TemporalityPreference;
	logRecordProcessor?: LogRecordProcessor | ReadonlyArray<LogRecordProcessor>;
	loggerMergeWithExisting?: boolean;
}) => {
	const asArray = <T>(value: T | ReadonlyArray<T> | undefined) =>
		value === undefined ? [] : Array.isArray(value) ? [...value] : [value];
	const ResourceLayer = Resource.layerFromEnv(
		Resource.configToAttributes(config.resource),
	);
	// NodeTracerProvider's only additions over BasicTracerProvider are
	// Node-specific plugins; none are configured here.
	const TracerLayer = Layer.provide(
		OtelTracer.layer,
		Layer.effect(
			OtelTracer.OtelTracerProvider,
			Effect.gen(function* () {
				const otelResource = yield* Resource.Resource;
				return yield* Effect.acquireRelease(
					Effect.sync(
						() =>
							new TracerProvider({
								resource: otelResource,
								spanProcessors: asArray(
									config.spanProcessor,
								) as SpanProcessor[],
							}),
					),
					(provider) =>
						Effect.promise(() =>
							provider.forceFlush().finally(() => provider.shutdown()),
						).pipe(Effect.ignore),
				);
			}),
		),
	);
	const spanProcessors = asArray(config.spanProcessor);
	const metricReaders = asArray(config.metricReader);
	const logProcessors = asArray(config.logRecordProcessor);
	const MetricsLayer =
		metricReaders.length > 0
			? OtelMetrics.layer(() => metricReaders as never, {
					temporality: config.metricTemporality,
				})
			: Layer.empty;
	const LoggerLayer =
		logProcessors.length > 0
			? Layer.provide(
					OtelLogger.layer({
						mergeWithExisting: config.loggerMergeWithExisting,
					}),
					OtelLogger.layerLoggerProvider(
						logProcessors as [LogRecordProcessor, ...LogRecordProcessor[]],
					),
				)
			: Layer.empty;
	return Layer.mergeAll(
		spanProcessors.length > 0 ? TracerLayer : Layer.empty,
		MetricsLayer,
		LoggerLayer,
	).pipe(Layer.provideMerge(ResourceLayer));
};

export const TelemetryLive = (serviceName: string) => {
	const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
	if (!endpoint) return Layer.empty;
	const base = endpoint.replace(/\/$/, "");
	return sdkLayer({
		resource: resource(serviceName),
		spanProcessor: new BatchSpanProcessor({
			exporter: new OTLPTraceExporter({ url: `${base}/v1/traces` }),
		}),
		metricReader: new PeriodicExportingMetricReader({
			exporter: new OTLPMetricExporter({ url: `${base}/v1/metrics` }),
		}),
		logRecordProcessor: new BatchLogRecordProcessor({
			exporter: new OTLPLogExporter({ url: `${base}/v1/logs` }),
		}),
	});
};
export const TelemetryTest = () => {
	const spans = new InMemorySpanExporter();
	const logs = new InMemoryLogRecordExporter();
	const metrics = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
	const reader = new PeriodicExportingMetricReader({
		exporter: metrics,
		exportIntervalMillis: 60000,
	});
	const logProcessor = new SimpleLogRecordProcessor({ exporter: logs });
	const layer = sdkLayer({
		resource: resource("stellarc-test"),
		spanProcessor: new SimpleSpanProcessor({ exporter: spans }),
		logRecordProcessor: logProcessor,
		metricReader: reader,
	});
	return { layer, spans, logs, metrics, reader, logProcessor };
};
