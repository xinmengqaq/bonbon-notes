import { Fragment } from "react";
import { Icon } from "../icons.ts";
import type { IconName } from "../icons.ts";
import type {
  ConfirmSummaryEmpty,
  ConfirmSummaryFlowNode,
  ConfirmSummaryFlowResult,
  ConfirmSummarySection,
  ConfirmSummaryStat,
  ConfirmSummaryTone,
} from "./confirmSummary.ts";
import "./confirm-summary.css";

export interface ConfirmSummaryProps {
  /** 要展示的摘要段；只负责排版，不做业务判断。 */
  readonly sections: readonly ConfirmSummarySection[];
}

/** 确认框的视觉化摘要：对象→目标流程、结果徽标、数量磁贴、空态、警示条与列表，可按需组合复用。 */
export function ConfirmSummary({ sections }: ConfirmSummaryProps) {
  return (
    <div className="confirm-summary">
      {sections.map((section, index) => (
        <SummarySection key={`${section.kind}:${index}`} section={section} />
      ))}
    </div>
  );
}

type ImpactSectionModel = Extract<ConfirmSummarySection, { kind: "impact" }>;
type FlowSectionModel = Extract<ConfirmSummarySection, { kind: "flow" }>;

function SummarySection({ section }: { section: ConfirmSummarySection }) {
  switch (section.kind) {
    case "notice":
      return (
        <p className="confirm-summary__notice" data-tone={section.tone ?? "warn"}>
          <span className="confirm-summary__notice-icon">
            <Icon name={section.icon ?? "warning"} size={15} strokeWidth={1.9} />
          </span>
          <span className="confirm-summary__notice-text">{section.text}</span>
        </p>
      );
    case "flow":
      return <FlowSection section={section} />;
    case "impact":
      return <ImpactSection section={section} />;
    case "list":
      return (
        <div className="confirm-summary__list-block">
          <span className="confirm-summary__list-label">{section.label}</span>
          <ul className="confirm-summary__list">
            {section.items.map((item, index) => (
              <li key={`${item.text}:${index}`} className="confirm-summary__list-item">
                {item.icon === undefined ? null : (
                  <span className="confirm-summary__list-icon">
                    <Icon name={item.icon} size={13} strokeWidth={1.8} />
                  </span>
                )}
                <span className="confirm-summary__list-text">{item.text}</span>
              </li>
            ))}
          </ul>
        </div>
      );
  }
}

function FlowSection({ section }: { section: FlowSectionModel }) {
  return (
    <div className="confirm-summary__flow">
      <FlowCard node={section.from} role="from" />
      <span className="confirm-summary__arrow" aria-hidden="true">
        <Icon name="arrowRight" size={15} strokeWidth={2} />
      </span>
      <FlowCard node={section.to} role="to" result={section.result} />
    </div>
  );
}

function FlowCard({
  node,
  role,
  result,
}: {
  node: ConfirmSummaryFlowNode;
  role: "from" | "to";
  result?: ConfirmSummaryFlowResult;
}) {
  const tone = node.tone ?? (role === "to" ? "brand" : "neutral");
  return (
    <div
      className={`confirm-summary__flow-card confirm-summary__flow-card--${role}`}
      data-tone={role === "to" ? tone : undefined}
    >
      <div className="confirm-summary__flow-icons">
        <IconTile name={node.icon} tone={tone} size="lg" />
        {node.extraIcons?.map((extra, index) => (
          <IconTile
            key={`${extra.name}:${index}`}
            name={extra.name}
            tone={extra.tone ?? "neutral"}
            size="lg"
          />
        ))}
      </div>
      {node.segments !== undefined && node.segments.length > 0 ? (
        <div className="confirm-summary__path">
          {node.segments.map((segment, index) => (
            <Fragment key={`${segment}:${index}`}>
              {index > 0 ? (
                <span className="confirm-summary__path-sep" aria-hidden="true">
                  ›
                </span>
              ) : null}
              <span
                className="confirm-summary__path-segment"
                data-last={index === node.segments!.length - 1 ? "true" : undefined}
              >
                {segment}
              </span>
            </Fragment>
          ))}
        </div>
      ) : (
        <span className="confirm-summary__flow-title">{node.title}</span>
      )}
      {node.subtitle === undefined ? null : (
        <span className="confirm-summary__flow-subtitle">{node.subtitle}</span>
      )}
      {result === undefined ? null : (
        <div className="confirm-summary__result">
          {result.label === undefined ? null : (
            <span className="confirm-summary__result-label">{result.label}</span>
          )}
          <ul className="confirm-summary__badges">
            {result.items.map((item, index) => (
              <li key={`${item.text}:${index}`} className="confirm-summary__badge">
                {item.icon === undefined ? null : (
                  <span className="confirm-summary__badge-icon">
                    <Icon name={item.icon} size={12} strokeWidth={1.9} />
                  </span>
                )}
                <span className="confirm-summary__badge-text">{item.text}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function ImpactSection({ section }: { section: ImpactSectionModel }) {
  const empty: ConfirmSummaryEmpty | undefined =
    section.empty ??
    (section.stats.length === 0 && section.text !== undefined
      ? { icon: section.icon, tone: section.tone, label: section.text }
      : undefined);
  return (
    <div className="confirm-summary__impact">
      {section.stats.length > 0 ? (
        <ul
          className="confirm-summary__tiles"
          data-count={section.stats.length === 1 ? "1" : "many"}
        >
          {section.stats.map((stat, index) => (
            <StatTile key={`${stat.label}:${index}`} stat={stat} />
          ))}
        </ul>
      ) : empty === undefined ? null : (
        <div className="confirm-summary__empty" data-tone={empty.tone ?? "neutral"}>
          <IconTile name={empty.icon ?? "folder"} tone={empty.tone ?? "neutral"} />
          <span className="confirm-summary__empty-label">{empty.label}</span>
        </div>
      )}
    </div>
  );
}

function StatTile({ stat }: { stat: ConfirmSummaryStat }) {
  const tone = stat.tone ?? "neutral";
  return (
    <li
      className="confirm-summary__tile"
      data-tone={tone}
      data-zero={stat.value === 0 ? "true" : undefined}
    >
      <span className="confirm-summary__tile-icon">
        <Icon name={stat.icon ?? "note"} size={16} strokeWidth={1.8} />
      </span>
      <span className="confirm-summary__tile-body">
        <span className="confirm-summary__tile-value">{stat.value}</span>
        <span className="confirm-summary__tile-label">{stat.label}</span>
      </span>
    </li>
  );
}

function IconTile({
  name,
  tone = "neutral",
  size = "md",
}: {
  name: IconName;
  tone?: ConfirmSummaryTone;
  size?: "md" | "lg";
}) {
  return (
    <span className="confirm-summary__icon" data-tone={tone} data-size={size}>
      <Icon name={name} size={size === "lg" ? 17 : 15} strokeWidth={1.8} />
    </span>
  );
}
