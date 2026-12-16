use crate::plugin_engine::{host_api, manifest};
use rquickjs::{Context, Function, Object, Runtime};
use serde_json::{json, Value};

// Full production bundles, actual host line builders and native parsing. Only
// credentials/HTTP are synthetic; unexpected filesystem mutations fail the probe.
fn probe(id: &str, setup: &str) -> Result<Value, String> {
    let plugin = manifest::load_plugins_from_dir(
        &std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../plugins"),
    )
    .into_iter()
    .find(|plugin| plugin.manifest.id == id)
    .unwrap();
    let runtime = Runtime::new().unwrap();
    Context::full(&runtime).unwrap().with(|vm| {
        vm.globals().set("sha256", Function::new(vm.clone(), |value: String| crate::safe_file::sha256_hex(value.as_bytes())).unwrap()).unwrap();
        vm.eval::<(), _>(r#"
          const calls=[],logs=[];
          const denied=()=>{throw 'Unexpected synthetic host operation';};
          const ctx={nowIso:'2026-10-20T00:00:00Z',app:{platform:'darwin'},host:{
            config:{get:()=>null},env:{get:()=>null},crypto:{sha256Hex:sha256},
            fs:{exists:()=>false,readText:denied,writeText:denied},
            sqlite:{query:()=> '[]',exec:denied},keychain:{readGenericPassword:()=>null,writeGenericPassword:denied},
            http:{request:denied},log:{info:s=>logs.push(s),warn:s=>logs.push(s),error:s=>logs.push(s)}
          }};
          globalThis.__openusage_ctx=ctx;
          const reply=(body,status=200)=>({status,bodyText:JSON.stringify(body)});
        "#).unwrap();
        host_api::inject_utils(&vm).unwrap();
        vm.eval::<(), _>(plugin.entry_script.as_bytes()).unwrap();
        vm.eval::<(), _>(setup).unwrap();
        let output: Object = vm.eval("__openusage_plugin.probe(ctx)")
            .map_err(|_| super::extract_error_string(&vm))?;
        let lines = super::parse_lines(&output)?;
        let metadata: String = vm.eval("JSON.stringify({calls,logs})").unwrap();
        let mut result: Value = serde_json::from_str(&metadata).unwrap();
        result["lines"] = serde_json::to_value(lines).unwrap();
        assert!(result["lines"].as_array().unwrap().iter().all(|line| line["label"] != "Error"), "{id}: {result}");
        Ok(result)
    })
}

fn line<'a>(result: &'a Value, label: &str) -> &'a Value {
    result["lines"]
        .as_array()
        .unwrap()
        .iter()
        .find(|line| line["label"] == label)
        .unwrap_or_else(|| panic!("missing {label}: {result}"))
}

const CLAUDE: &str = r#"
  ctx.host.keychain.readGenericPassword=()=>JSON.stringify({claudeAiOauth:{accessToken:'synthetic-oauth',subscriptionType:'pro'}});
  let usage={five_hour:{utilization:20},seven_day:{utilization:10},extra_usage:{is_enabled:true,currency:'BHD',decimal_places:3,used_credits:1234,monthly_limit:10000},
    limits:[{kind:'weekly_scoped',group:'weekly',percent:0.5,resets_at:'2026-12-01T00:00:00Z',scope:{model:{id:'private-fable',display_name:'Fable'}}},
      {kind:'weekly_scoped',group:'weekly',percent:25,scope:{model:{id:'private-other',display_name:'New Model'}}}]};
  ctx.host.http.request=options=>{calls.push(options.url);if(!options.url.endsWith('/api/oauth/usage'))return denied();return reply(usage)};
"#;

#[test]
fn claude_full_bundle_keeps_bhd_precision_and_dynamic_models_through_native_parser() {
    let result = probe("claude", CLAUDE).unwrap();
    assert_eq!(line(&result, "Extra Spent")["value"], "BHD 1.234");
    assert_eq!(line(&result, "Extra Limit")["value"], "BHD 10.000");
    assert_eq!(line(&result, "Fable Weekly")["limitResourceKey"], "fable");
    assert_eq!(line(&result, "Fable Weekly")["used"].as_f64(), Some(0.5));
    assert_eq!(
        line(&result, "New Model Weekly")["format"],
        json!({"kind":"percent"})
    );
    assert!(line(&result, "New Model Weekly")
        .get("limitResourceKey")
        .is_none());
    assert!(!result["lines"].to_string().contains("private-"));
    assert!(!result["lines"]
        .as_array()
        .unwrap()
        .iter()
        .any(|line| line["label"] == "Extra usage spent"));
}

#[test]
fn claude_product_shares_preserve_the_weekly_resource_without_another_call() {
    let setup = format!(r#"{CLAUDE}
        usage.seven_day_breakdown={{rows:[
            {{key:'private-id',display_name:'Claude Code',percent:75,percent_of_limit:7}},
            {{key:'chat',display_name:'Chats',percent:25,percent_of_limit:3}}
        ]}};
    "#);
    let result = probe("claude", &setup).unwrap();
    assert_eq!(result["calls"].as_array().unwrap().len(), 1);
    assert_eq!(line(&result, "Weekly")["used"].as_f64(), Some(10.0));
    let code = line(&result, "Weekly Share · Claude Code");
    assert_eq!(code["type"], "text");
    assert_eq!(code["value"], "75%");
    assert!(code.get("limitResourceKey").is_none());
    assert!(!result.to_string().contains("private-id"));
    let invalid = probe("claude", &format!("{setup}\nusage.seven_day_breakdown.rows[1].percent=true;")).unwrap();
    assert_eq!(line(&invalid, "Weekly")["used"].as_f64(), Some(10.0));
    assert!(!invalid.to_string().contains("Weekly Share"));
    assert!(!invalid.to_string().contains("private-id"));
}

#[test]
fn claude_usd_resource_keeps_reported_decimal_scale_and_bad_money_is_partial() {
    let usd = probe(
        "claude",
        &format!("{CLAUDE}\nusage.extra_usage.currency='USD';"),
    )
    .unwrap();
    assert_eq!(
        line(&usd, "Extra usage spent")["used"].as_f64(),
        Some(1.234)
    );
    assert_eq!(
        line(&usd, "Extra usage spent")["format"],
        json!({"kind":"dollars"})
    );
    let invalid = probe(
        "claude",
        &format!("{CLAUDE}\nusage.extra_usage.decimal_places=-1;"),
    )
    .unwrap();
    assert_eq!(line(&invalid, "Extra Spent")["value"], "Unavailable");
    assert_eq!(line(&invalid, "Session")["used"].as_f64(), Some(20.0));
}

#[test]
fn claude_external_model_name_preserves_unicode_at_the_native_string_boundary() {
    let name = format!("{}😀 trailing model text", "A".repeat(79));
    let setup = format!(
        "{CLAUDE}\nusage.limits=[{{kind:'weekly_scoped',group:'weekly',percent:25,scope:{{model:{{display_name:{}}}}}}}];",
        serde_json::to_string(&name).unwrap()
    );
    let result = probe("claude", &setup).unwrap();
    let expected = format!("{}😀 Weekly", "A".repeat(79));
    assert_eq!(line(&result, &expected)["used"].as_f64(), Some(25.0));
    assert_eq!(line(&result, "Session")["used"].as_f64(), Some(20.0));
}

const SYNTHETIC: &str = r#"
  ctx.host.env.get=name=>name==='SYNTHETIC_API_KEY'?'synthetic-key':null;
  let usage={planWeeklyLimit:{percentRemaining:0.5,nextRegenAt:'2026-11-07T00:30:00+08:00',nextRegenPercent:0.5},
    rollingFiveHourLimit:{max:100,remaining:0,limited:true},subscription:{limit:500,requests:0},search:{hourly:{limit:250,requests:5}}};
  ctx.host.http.request=options=>{calls.push(options.url);if(options.url!=='https://api.synthetic.new/v2/quotas'||options.headers.Authorization!=='Bearer synthetic-key')return denied();return reply({data:usage})};
"#;

#[test]
fn synthetic_full_bundle_preserves_weekly_precision_and_regeneration_text_without_reset() {
    let result = probe("synthetic", SYNTHETIC).unwrap();
    assert_eq!(line(&result, "Weekly")["used"].as_f64(), Some(99.5));
    assert!(line(&result, "Weekly")["resetsAt"].is_null());
    assert!(line(&result, "Weekly")["periodDurationMs"].is_null());
    assert_eq!(
        line(&result, "Next Regen")["value"],
        "2026-11-06T16:30:00.000Z"
    );
    assert_eq!(
        line(&result, "Next Regen")["subtitle"],
        "UTC · Partial Regeneration, Not A Full Reset"
    );
    assert_eq!(line(&result, "Regen Percent")["value"], "0.5%");
    assert_eq!(result["lines"].as_array().unwrap().len(), 4);
}

#[test]
fn synthetic_invalid_new_plan_does_not_fall_back_to_retired_counter() {
    let error = probe(
        "synthetic",
        &format!("{SYNTHETIC}\nusage.planWeeklyLimit=null;"),
    )
    .unwrap_err();
    assert_eq!(
        error,
        "Synthetic weekly plan usage is unavailable. Try again later."
    );
}

const CURSOR: &str = r#"
  const token='a.'+ctx.base64.encode(JSON.stringify({sub:'auth0|synthetic-user',exp:9999999999}))+'.c';
  ctx.host.sqlite.query=(_db,sql)=>sql.includes('cursorAuth/accessToken')?JSON.stringify([{value:token}]):'[]';
  ctx.host.http.request=options=>{
    calls.push(options.url);
    if(options.url.endsWith('GetCurrentPeriodUsage'))return reply({enabled:true,planUsage:{limit:2000,totalSpend:500,totalPercentUsed:25},spendLimitUsage:{individualLimit:1000,individualRemaining:750}});
    if(options.url.endsWith('GetPlanInfo'))return reply({planInfo:{planName:'Pro'}});
    if(options.url.endsWith('/api/usage-summary'))return reply({membershipType:'unified_ultra',limitType:'user'});
    if(options.url.endsWith('/api/dashboard/v2/usage-status?scope=user')){
      if(options.headers.Cookie!=='WorkosCursorSessionToken=synthetic-user%3A%3A'+token)return denied();
      return reply({availability:'available',monthlyUsage:{usedCents:93,limitCents:1000,creditsUsedCents:500,periodStart:'2026-10-01T00:00:00Z',resetsAt:'2026-11-01T00:00:00Z'}});
    }
    return reply({});
  };
"#;

#[test]
fn cursor_full_bundle_exports_one_monthly_resource_without_changing_included_usage() {
    let result = probe("cursor", CURSOR).unwrap();
    assert_eq!(line(&result, "On-demand")["limitResourceKey"], "onDemand");
    assert_eq!(line(&result, "On-demand")["used"].as_f64(), Some(0.93));
    assert_eq!(line(&result, "On-demand")["limit"].as_f64(), Some(10.0));
    assert_eq!(
        line(&result, "On-demand")["resetsAt"],
        "2026-11-01T00:00:00Z"
    );
    assert_eq!(line(&result, "Total usage")["used"].as_f64(), Some(25.0));
    assert_eq!(line(&result, "Billing Scope")["value"], "Current User");
    assert_eq!(
        result["lines"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|line| line["label"] == "On-demand")
            .count(),
        1
    );
    assert!(!result["calls"].to_string().contains("usage-events"));
}

fn cursor_monthly_only_binding(connection_key: &str, reject_monthly: bool) -> String {
    format!(
        r#"{CURSOR}
        const selectedKey={key};
        const otherToken='a.'+ctx.base64.encode(JSON.stringify({{sub:'auth0|unselected-user',exp:9999999999}}))+'.c';
        if(selectedKey==='cursor-cli')ctx.host.sqlite.query=(_db,sql)=>sql.includes('cursorAuth/accessToken')?JSON.stringify([{{value:otherToken}}]):'[]';
        ctx.host.keychain.readGenericPassword=service=>service==='cursor-access-token'?(selectedKey==='cursor-cli'?token:otherToken):null;
        const ordinaryRequest=ctx.host.http.request;
        ctx.host.http.request=options=>{{
          if(options.url.endsWith('/api/auth/me')){{calls.push(options.url);return reply({{sub:'auth0|synthetic-user'}})}}
          if(options.url.endsWith('GetCurrentPeriodUsage')){{calls.push(options.url);return reply({{enabled:true}})}}
          if({reject_monthly}&&options.url.includes('/usage-status?')){{calls.push(options.url);return reply({{}},403)}}
          return ordinaryRequest(options);
        }};
        const target={{connectionKey:selectedKey}};
        target.credentialGeneration=__openusage_plugin.credentialGeneration(ctx,target);
        const scopedProbe=__openusage_plugin.probe;
        __openusage_plugin.probe=ctx=>scopedProbe(ctx,target);
        "#,
        key = serde_json::to_string(connection_key).unwrap(),
    )
}

#[test]
fn cursor_desktop_and_cli_bindings_can_publish_only_verified_monthly_spending() {
    for key in ["cursor-desktop", "cursor-cli"] {
        let result = probe("cursor", &cursor_monthly_only_binding(key, false)).unwrap();
        assert_eq!(result["lines"].as_array().unwrap().len(), 2);
        assert_eq!(line(&result, "On-demand")["used"].as_f64(), Some(0.93));
        assert_eq!(line(&result, "On-demand")["limitResourceKey"], "onDemand");
        assert_eq!(line(&result, "Billing Scope")["value"], "Current User");
    }
}

#[test]
fn cursor_monthly_only_bindings_keep_the_original_error_when_personal_billing_is_denied() {
    for key in ["cursor-desktop", "cursor-cli"] {
        assert_eq!(
            probe("cursor", &cursor_monthly_only_binding(key, true)).unwrap_err(),
            "No active Cursor subscription."
        );
    }
}

#[test]
fn antigravity_cli_quota_uses_the_official_command_without_other_host_access() {
    let output = probe("antigravity-cli", r#"
        ctx.host.keychain.readGenericPassword = denied;
        ctx.host.fs.exists = denied;
        ctx.host.antigravity = {usage: () => {
          calls.push("usage");
          return JSON.stringify({status:"SUCCESS",command:{name:"usage",data:{
            groups:[{buckets:[
              {id:"gemini-5h",window:"5h",remaining_fraction:0.75,reset_time:"2028-02-29T03:02:03.123456+02:00"},
              {id:"3p-weekly",window:"weekly",remaining_fraction:0}
            ]}]
          }}});
        }};
    "#).unwrap();
    assert_eq!(output["calls"], json!(["usage"]));
    assert_eq!(output["logs"], json!([]));
    assert_eq!(line(&output, "Gemini 5h")["used"].as_f64(), Some(25.0));
    assert_eq!(line(&output, "Gemini 5h")["resetsAt"], "2028-02-29T01:02:03.123Z");
    assert_eq!(line(&output, "Other Weekly")["used"].as_f64(), Some(100.0));
}
