import { useRef, useState } from "react";
import { Check, ChevronRight, MessageCircleQuestion } from "lucide-react";
import type { Event, QuestionAnswer } from "./protocol";
import { Badge, Button, TextArea } from "./ui";

type QuestionRequest = Extract<Event["event"], { kind: "question" }>;
type Draft = { selected: number[]; custom: boolean; text: string };
export function QuestionCard({
  request,
  resolved,
  answers,
  disabled,
  busy,
  record = false,
  onAnswer,
}: {
  request: QuestionRequest;
  resolved?: boolean;
  answers?: QuestionAnswer[] | null;
  disabled?: boolean;
  busy?: boolean;
  record?: boolean;
  onAnswer: (answers: QuestionAnswer[] | null) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const customInputs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  function draft(id: string): Draft {
    return drafts[id] ?? { selected: [], custom: false, text: "" };
  }
  function update(id: string, change: (value: Draft) => Draft) {
    setDrafts((old) => ({
      ...old,
      [id]: change(old[id] ?? { selected: [], custom: false, text: "" }),
    }));
  }
  function focusCustomInput(id: string) {
    window.requestAnimationFrame(() => {
      const el = customInputs.current[id];
      if (!el) return;
      el.focus();
      el.scrollIntoView?.({ block: "nearest" });
    });
  }
  const result: QuestionAnswer[] = request.questions.map((question) => ({
    question_id: question.id,
    option_indices: draft(question.id).selected,
    text: draft(question.id).custom
      ? draft(question.id).text.trim() || null
      : null,
  }));
  const answeredFlags = result.map((answer, index) => {
    const count = answer.option_indices.length + Number(!!answer.text);
    return (
      count > 0 &&
      (request.questions[index].multi_select || count === 1) &&
      (!draft(answer.question_id).custom || !!answer.text)
    );
  });
  const answeredCount = answeredFlags.filter(Boolean).length;
  const valid = answeredFlags.every(Boolean);
  const multiQuestion = request.questions.length > 1;
  if (record || resolved)
    return (
      <details className="question-result activity-row">
        <summary>
          <MessageCircleQuestion size={14} className="activity-icon" />
          <span className="activity-label">回答问题</span>
          <span className="activity-status">
            {!resolved
              ? "等待回答"
              : answers === undefined
                ? "问题已过期"
                : answers === null
                  ? "已跳过"
                  : "已回答"}
          </span>
          <ChevronRight size={13} className="activity-chevron" />
        </summary>
        <div className="question-record">
          {request.questions.map((question) => {
            const answer = answers?.find(
              (answer) => answer.question_id === question.id,
            );
            return (
              <div key={question.id}>
                <p>{question.text}</p>
                {answer && (
                  <p className="question-record-answer">
                    {[
                      ...answer.option_indices.map(
                        (index) => question.options[index]?.label ?? "",
                      ),
                      answer.text,
                    ]
                      .filter(Boolean)
                      .join("、")}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </details>
    );
  return (
    <form
      className="approval-card question-card"
      aria-label="待回答问题"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !disabled && !busy) onAnswer(result);
      }}
    >
      <header className="question-header">
        <MessageCircleQuestion size={14} aria-hidden="true" />
        <span>需要你的回答</span>
        {multiQuestion && (
          <span className="question-progress">
            {answeredCount}/{request.questions.length}
          </span>
        )}
      </header>
      <div className="question-fields">
        {request.questions.map((question) => {
          const current = draft(question.id);
          const headerTag = question.header?.trim();
          const showHeaderTag = Boolean(
            headerTag && headerTag !== question.text.trim(),
          );
          return (
            <fieldset key={question.id} disabled={disabled || busy}>
              <legend className="question-legend">
                {showHeaderTag && (
                  <Badge className="question-header-tag">{headerTag}</Badge>
                )}
                <span className="question-legend-text">{question.text}</span>
                {question.multi_select && (
                  <span className="question-selection-hint">多选</span>
                )}
              </legend>
              <div className="question-choices">
                {question.options.map((option, index) => {
                  const checked = current.selected.includes(index);
                  return (
                    <label key={index} className="question-choice">
                      <input
                        className="question-choice-input"
                        type={question.multi_select ? "checkbox" : "radio"}
                        name={`${request.request_id}:${question.id}`}
                        checked={checked}
                        onChange={() =>
                          update(question.id, (old) =>
                            question.multi_select
                              ? {
                                  ...old,
                                  selected: old.selected.includes(index)
                                    ? old.selected.filter((i) => i !== index)
                                    : [...old.selected, index],
                                }
                              : { ...old, selected: [index], custom: false },
                          )
                        }
                      />
                      <span
                        className={`question-choice-control${question.multi_select ? "" : " is-radio"}`}
                        aria-hidden="true"
                      >
                        {checked && <Check size={11} strokeWidth={2.75} />}
                      </span>
                      <span className="question-choice-copy">
                        <strong>{option.label}</strong>
                        {option.description && (
                          <small>{option.description}</small>
                        )}
                      </span>
                    </label>
                  );
                })}
                <div
                  className={`question-choice-other${current.custom ? " is-checked" : ""}`}
                >
                  <label className="question-choice question-choice--compact">
                    <input
                      className="question-choice-input"
                      type={question.multi_select ? "checkbox" : "radio"}
                      name={`${request.request_id}:${question.id}`}
                      checked={current.custom}
                      onChange={() => {
                        const willEnable = question.multi_select
                          ? !current.custom
                          : true;
                        update(question.id, (old) => ({
                          ...old,
                          custom: willEnable,
                          selected: question.multi_select ? old.selected : [],
                        }));
                        if (willEnable) focusCustomInput(question.id);
                      }}
                    />
                    <span
                      className={`question-choice-control${question.multi_select ? "" : " is-radio"}`}
                      aria-hidden="true"
                    >
                      {current.custom && <Check size={11} strokeWidth={2.75} />}
                    </span>
                    <span className="question-choice-copy question-choice-copy--inline">
                      <strong>其他</strong>
                      <small>填写自己的回答</small>
                    </span>
                  </label>
                  {current.custom && (
                    <div className="question-custom-input">
                      <TextArea
                        ref={(el) => {
                          customInputs.current[question.id] = el;
                        }}
                        aria-label={`${question.header || question.text}的自填回答`}
                        placeholder="填写回答…"
                        maxLength={8000}
                        rows={2}
                        value={current.text}
                        onChange={(event) =>
                          update(question.id, (old) => ({
                            ...old,
                            text: event.target.value,
                          }))
                        }
                      />
                    </div>
                  )}
                </div>
              </div>
            </fieldset>
          );
        })}
      </div>
      <footer className="question-footer">
        <div className="approval-actions">
          <Button
            variant="subtle"
            size="sm"
            disabled={disabled || busy}
            onClick={() => onAnswer(null)}
          >
            跳过
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            busy={busy}
            disabled={disabled || busy || !valid}
          >
            {busy ? "正在提交…" : "提交回答"}
          </Button>
        </div>
      </footer>
    </form>
  );
}
