# Operaton BPMN -> Flowable BPMN. The BPMN 2.0 core (flows, gateways, timers, user/receive/service
# tasks, DI) carries over unchanged; only the vendor extensions are rewritten.
import re, sys
s = open(sys.argv[1]).read()
s = s.replace('xmlns:operaton="http://operaton.org/schema/1.0/bpmn"', 'xmlns:flowable="http://flowable.org/bpmn"')
s = s.replace('operaton:', 'flowable:')
s = s.replace('flowable:type="external"', 'flowable:type="external-worker"')
s = re.sub(r' flowable:historyTimeToLive="[^"]*"', '', s)
# 1. DMN business rule task -> Flowable's DMN service task (outputs land as top-level variables).
s = re.sub(r'<bpmn:businessRuleTask id="intake_rules" name="([^"]*)" flowable:decisionRef="intake_rules"[^>]*?(/?)>',
           lambda m: f'<bpmn:serviceTask id="intake_rules" name="{m[1]}" flowable:type="dmn"><bpmn:extensionElements>'
                     '<flowable:field name="decisionTableReferenceKey"><flowable:string>intake_rules</flowable:string></flowable:field>'
                     '</bpmn:extensionElements>' + ('</bpmn:serviceTask>' if m[2] else ''), s)
s = s.replace('</bpmn:businessRuleTask>', '</bpmn:serviceTask>')
s = s.replace("${intake.lane ==", "${lane ==")
# 2. Operaton formData/formField -> Flowable formProperty.
def form(m):
    body = m[0]
    fid = re.search(r'id="([^"]+)"', body)[1]
    dflt = re.search(r'defaultValue="([^"]+)"', body)
    vals = ''.join(f'<flowable:value id="{i}" name="{n}" />' for i, n in re.findall(r'<flowable:value id="([^"]+)" name="([^"]+)" />', body))
    return f'<flowable:formProperty id="{fid}" type="enum" required="true"' + (f' default="{dflt[1]}"' if dflt else '') + f'>{vals}</flowable:formProperty>'
s = re.sub(r'<flowable:formData>.*?</flowable:formData>', form, s, flags=re.S)
# 3. Output mappings on none events -> execution listeners that set the variable.
def io(m):
    sets = re.findall(r'<flowable:outputParameter name="([^"]+)">([^<]*)</flowable:outputParameter>', m[0])
    out = []
    for name, val in sets:
        expr = val[2:-1] if val.startswith('${') else f"'{val}'"
        out.append(f'<flowable:executionListener event="start" expression="${{execution.setVariable(\'{name}\', {expr})}}" />')
    return ''.join(out)
s = re.sub(r'<flowable:inputOutput>.*?</flowable:inputOutput>', io, s, flags=re.S)
open(sys.argv[2], 'w').write(s)
