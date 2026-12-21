// Only normalized issue fields are allowed into a review. Never copy a native
// error, free-form note, file name or family name into a shareable report.
const kinds = new Map(Object.entries({
  level:'楼层',wall:'墙体',room:'房间',opening:'门窗',roof:'屋面',slopedRoof:'坡屋面',floor:'地坪',highSupport:'高位支撑'
}));
const guidance = new Map(Object.entries({
  opening_count_mismatch:['门窗数量不符','按型号核对门窗表、平面图和对应构件。'],
  opening_floor_count_mismatch:['门窗楼层不符','总数一致，逐层复核门窗的宿主和标高。'],
  ambiguous_native_type_match:['门窗编号冲突','核对实例标记、类型标记、族名和门窗表。'],
  ambiguous_cad_quantity:['应建数量存疑','检查重复型号、总计和各层数量。'],
  unclassified_native_openings:['有门窗缺少型号','补查族或类型的编号，暂不按零计。'],
  unverified_native_level:['楼层归属未核实','从同版模型补取门窗标高和楼层编号。'],
  schedule_floor_quantities_unverified:['门窗表分层证据不完整','复核各楼层列和数量格，确认分层和与总计一致。'],
  schedule_total_unverified:['总数缺失或重复','复核门窗表的总计列。'],
  schedule_unreadable:['未读到门窗表数量','检查图幅范围和表头，补齐编号与数量。'],
  OPENING_OFFSET_3D:['门窗框三维偏移','复核宿主墙中面与框体实体的法向距离。'],
  OPENING_OFFSET_2D:['门窗平面偏移','区分开启扇与框线，再核对宿主墙中面。'],
  OPENING_FRAME_UNVERIFIED:['门窗实体未核实','检查宿主、洞宽和两侧框体实体。'],
  OPENING_SYMBOL_UNVERIFIED:['门窗平面表达未核实','核对对应楼层平面和两侧框线。'],
  FLOOR_COVERAGE_LOW:['首层覆盖不足','对照首层范围核查地坪轮廓、孔洞和排除区域。'],
  FLOOR_LEVEL_UNVERIFIED:['首层标高未定位','核实首层标高 ID 后重新审计。'],
  FLOOR_FOOTPRINT_UNVERIFIED:['首层范围不明','补充已配准的首层轮廓。'],
  FLOOR_GEOMETRY_UNVERIFIED:['轮廓不可核算','检查自交、孔洞和排除范围。'],
  inconsistent_floor_coverage:['覆盖数据矛盾','检查面积、比例、阈值与定位框，重新读取同版审计。'],
  WALL_END_GAP:['墙端存在间隙','复核相邻柱、横墙与门洞的实际位置。'],
  WALL_ISOLATED:['墙端未连接','检查两端及上下墙段是否实际接触。'],
  incomplete_wall:['墙体不连续','先核对缺口处是否为门洞或设计留空。'],
  incomplete_projection:['投影未覆盖','检查未覆盖区轮廓与同层原生面。'],
  missing_room:['未找到对应房间','在相应楼层核对房间名、定位点和边界。'],
  unclosed_room:['房间未闭合','检查房间边界、墙连接和分隔线。'],
  ambiguous_room:['房间对应不唯一','核对同名房间的位置和独立构件编号。'],
  missing_level:['楼层未匹配','核对图名、标高基准和原生楼层。'],
  ambiguous_level:['存在多个候选层','复核重名或同高楼层，明确建模基准。'],
  level_elevation_mismatch:['楼层标高不符','按项目原点复核图纸标高和原生层 ID。'],
  conflicting_cad_elevations:['图纸标高有冲突','逐图核对同层标高和坐标基准。'],
  frame_elevation_unverified:['图幅标高无依据','核对本图幅内标高文字的句柄、数值和楼层。'],
  scope_requires_review:['范围待核','逐项核实图幅、图元和范围依据，先勿补建。'],
  scope_digest_mismatch:['台账版本不一致','用当前台账摘要重新采集原生审计。'],
  scope_or_revision_mismatch:['文档或修订已变','重新读取文档身份与修订，再采集同范围证据。'],
  unregistered_coordinate_frame:['图纸未配准','核实图幅偏移及坐标基准。'],
  NATIVE_SCOPE_INCOMPLETE:['原生几何未取全','按构件编号复核实体或审计读取范围。'],
  COLUMN_GEOMETRY_UNVERIFIED:['柱实体未核实','核对柱实体截面、旋转和连接切口。'],
  WALL_SUPPORT_UNVERIFIED:['墙端支撑未核实','先检查关联柱的实体范围，再判断墙端是否接触。'],
  incomplete_construction_evidence:['构造证据不完整','按下列未核项补取原生证据。'],
  incomplete_native_readback:['原生回读不完整','补齐该修订的原生几何。'],
  incomplete_cad_comparison:['图模对照未核完','检查范围依据及对应的原生回读。']
}));
const fmt = n => String(Number(n.toFixed(2)));
const percent = n => (100*n).toFixed(2)+'%';
const xy = p => fmt(p.xMm)+', '+fmt(p.yMm);
const place = r => r.gapStart ? xy(r.gapStart)+' → '+xy(r.gapEnd) :
  r.boundsMm ? xy(r.boundsMm.min)+' ～ '+xy(r.boundsMm.max) : r.coordinates ? xy(r.coordinates) : '—';
const ref = r => r.elementId ?? r.scopeId ?? '—';
function detail(r) {
  const parts=[];
  if (r.openingCode) parts.push(r.openingCode);
  if (r.expected!=null) parts.push('应建 '+r.expected+'，读到 '+(r.actual??'待核'));
  for (const f of (r.floorCounts??[]).filter(f=>f.difference!==0).slice(0,4))
    parts.push((f.floorKey??'待核层')+' '+f.expected+'/'+f.actual);
  if (r.gapLengthMm!=null) parts.push('缺口 '+fmt(r.gapLengthMm)+' mm');
  if (r.measuredMm!=null) parts.push(fmt(r.measuredMm)+' mm');
  if (r.missingAreaM2!=null) parts.push('缺 '+fmt(r.missingAreaM2)+' m²');
  if (r.excessAreaM2>0) parts.push('超出 '+fmt(r.excessAreaM2)+' m²');
  if (r.relatedId) parts.push('关联 '+r.relatedId);
  if (r.cadHandles?.length) parts.push('图元 '+r.cadHandles.slice(0,4).join('、'));
  return parts.join('，')||'—';
}

export function renderCompletenessReview({findings,uncertainties,waived,stageOnly,revision,
  coverageSummary:coverage,levelBindings,matchedByKind}) {
  const groups=new Map();
  for (const row of [...findings,...uncertainties]) {
    const {severity,layer,kind}=row, code=row.reason??row.code;
    const key=[severity,layer,code,kind].join('/');
    if (!groups.has(key)) {
      const [label,action]=guidance.get(code)??['证据待查','按问题代码核对原始证据。'];
      groups.set(key,{severity,layer,code,kind,label:(kinds.has(kind)&&code==='scope_requires_review'?kinds.get(kind)+' · ':'')+label,
        action,count:0,samples:[]});
    }
    const group=groups.get(key);
    group.count++;
    if(group.samples.length<3)group.samples.push(row);
  }
  const ordered=[...groups.values()].sort((a,b)=>
    Number(a.severity!=='P0')-Number(b.severity!=='P0') ||
    Number(a.code==='scope_requires_review')-Number(b.code==='scope_requires_review') ||
    Number(b.code.startsWith('opening_'))-Number(a.code.startsWith('opening_')) ||
    b.count-a.count);
  const reviewGroups=ordered.map(({samples,...g})=>({...g,sampleRefs:samples.map(ref)}));
  const lines=[
    '## '+(stageOnly?'阶段复核清单':'防漏建复核')+' · 修订 '+revision,
    '',
    '阻断项 '+findings.length+' 条，未核实 '+uncertainties.length+' 条，已按依据排除 '+waived.length+' 条。'+
      (stageOnly?'快速模式只作阶段复核。':ordered.length?'暂缓签发。':'本项通过，签发仍需核对其他交付条件。'),
  ];
  if (coverage) lines.push('','首层覆盖 **'+percent(coverage.ratio)+'**（要求 '+percent(coverage.threshold)+'），已覆盖 '+
    fmt(coverage.coveredM2)+' / '+fmt(coverage.expectedM2)+' m²，未覆盖 '+fmt(coverage.uncoveredM2)+' m²。'+
    (coverage.locationCount?'共 '+coverage.locationCount+' 个定位框，多个框可能指向同一缺口。':''));
  if (levelBindings.length) lines.push('','楼层对应关系　'+levelBindings.slice(0,20).map(l=>l.floorKey+' → '+l.levelId+
    (l.elevationMm!=null?'（'+fmt(l.elevationMm)+' mm）':'')).join('，')+(levelBindings.length>20?' 等。':'。'));
  const observed=Object.entries(matchedByKind).map(([k,n])=>kinds.get(k)+' '+n);
  if (observed.length) lines.push('','已匹配的图纸条目　'+observed.join('，')+'。');
  if (ordered.length) {
    lines.push('','| 优先级 | 复核内容 | 条数 | 建议操作 |','|---|---|---:|---|');
    for (const g of ordered.slice(0,40)) lines.push('| '+(g.severity==='P0'?'P0':'待核')+' | '+
      g.label+(guidance.has(g.code)?'':'（'+g.code+'）')+' | '+g.count+' | '+g.action+' |');
    lines.push('','### 定位示例','','| 复核内容 | 构件或范围编号 | 坐标或范围（mm） | 量值与依据 |','|---|---|---|---|');
    for (const g of ordered.slice(0,40)) for (const r of g.samples)
      lines.push('| '+g.label+' | '+ref(r)+' | '+place(r)+' | '+detail(r)+' |');
    lines.push('','每类最多列 3 条示例，完整清单见结构化结果 findings、uncertainties 和 waived。');
  }
  return {reviewGroups,markdown:lines.join('\n')};
}
