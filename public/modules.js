/* Giao diện các module: Tổng quan, Chấm công, Nghỉ phép, Lương, Cấu hình.
   Dùng các hàm chung của index.html: $, esc, api, modal, fail, mng, render, me, ROLES */
var fmt = function (n) { return Number(n || 0).toLocaleString('vi-VN'); };
var thisMonth = function () { var d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2); };
var DOW = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
var dmy = function (s) { return s ? s.slice(8) + '/' + s.slice(5, 7) : ''; };
var attM = thisMonth(), attEmp = null, attQ = '', attDept = '', attPage = 1, lvS = '', leaveQ = '', leaveMonth = '', leaveDept = '', leavePage = 1,
  otQ = '', otMonth = '', otDept = '', otPage = 1, empPage = 1, payTab = 'periods', payOpen = null, payMonth = '', slips = [];

var dashboardClockTimer = null;
function resetViews() { attEmp = null; payOpen = null; if (typeof hrmKioskStop === 'function') hrmKioskStop(); }
function kpi(label, val, sub, icon) { var n=Number(val)||0;return '<div class="kpi"><div class="kpi-head"><span class="ki">' + ico(icon || 'doc') + '</span><span class="kpi-trend neutral">— Cập nhật</span></div><div class="v" data-count="'+n+'">' + fmt(n) + '</div><small>' + label + '</small>' + (sub ? '<small>' + sub + '</small>' : '') + '<svg class="kpi-spark" viewBox="0 0 96 24" aria-hidden="true"><polyline points="0,18 16,16 30,18 45,10 60,13 77,7 96,9"></polyline></svg></div>'; }
function animateDashboardCounters(){document.querySelectorAll('#v .kpi [data-count]').forEach(function(el){var target=Number(el.getAttribute('data-count'))||0,start=0,t0=performance.now();function step(now){var p=Math.min(1,(now-t0)/500),e=1-Math.pow(1-p,3);el.textContent=fmt(Math.round(start+(target-start)*e));if(p<1)requestAnimationFrame(step)}requestAnimationFrame(step)})}
function updateDashboardClock(){var el=$('dashboardClock');if(el)el.textContent=new Date().toLocaleTimeString('vi-VN',{hour:'2-digit',minute:'2-digit',second:'2-digit'})}
function startDashboardClock(){if(dashboardClockTimer)clearInterval(dashboardClockTimer);updateDashboardClock();dashboardClockTimer=setInterval(updateDashboardClock,1000)}
function attendanceHeatmap(days,month){var rows=days||[];if(!rows.length)return '<div class="empty-state heatmap-empty"><div class="empty-art">·</div><p>Chưa có dữ liệu chấm công</p><small>Hệ thống sẽ hiển thị lịch sau khi có ngày công.</small></div>';return '<div class="heatmap-head"><span>Thấp</span><i class="heatmap-legend low"></i><i class="heatmap-legend mid"></i><i class="heatmap-legend high"></i><span>Cao</span></div><div class="heatmap-grid" aria-label="Lịch chấm công tháng '+esc(month)+'">'+rows.map(function(day){var s=String(day.status||''),level=/Đi làm/.test(s)&&!/muộn/.test(s)?'high':/muộn|Thiếu/.test(s)?'mid':/Nghỉ phép/.test(s)?'leave':/Vắng/.test(s)?'bad':'low';return '<div class="heat-cell '+level+'" title="'+esc(day.date+' · '+(day.status||'Chưa ghi nhận'))+'"><span>'+esc(String(Number(day.date.slice(-2))))+'</span></div>'}).join('')+'</div><div class="heatmap-caption">'+esc(month)+' · Màu đậm hơn thể hiện ngày công tốt hơn</div>'}
function doughnutChart(data,total){
 var colors=['var(--ok)','var(--wa)','var(--pri)','var(--bd)'],sum=data.reduce(function(s,x){return s+Number(x.value||0)},0),denom=Math.max(Number(total)||0,sum),circ=301.59,gap=3,offset=0;
 var segments=data.map(function(item,i){var value=Number(item.value||0),arc=denom?value/denom*(circ-gap*data.length):0,html='<circle class="attendance-segment" cx="60" cy="60" r="48" stroke="'+colors[i]+'" stroke-dasharray="'+arc.toFixed(2)+' '+circ+'" stroke-dashoffset="-'+offset.toFixed(2)+'"></circle>';offset+=arc+gap;return html}).join('');
 var empty=sum===Number(data[data.length-1]&&data[data.length-1].value||0)&&sum>0;
 var legend=data.map(function(item,i){var value=Number(item.value||0),percent=denom?Math.round(value/denom*100):0;return '<div class="simple-legend-row"><i style="background:'+colors[i]+'"></i><span>'+esc(item.name)+'</span><b>'+fmt(value)+'</b><small>'+percent+'%</small></div>'}).join('');
 return '<div class="simple-attendance"><div class="simple-donut"><svg viewBox="0 0 120 120" role="img" aria-label="Tình hình chấm công hôm nay"><circle class="attendance-ring-track" cx="60" cy="60" r="48"></circle>'+segments+'</svg><div class="attendance-ring-center"><strong>'+fmt(total)+'</strong><span>nhân sự</span></div></div><div class="simple-attendance-info"><h3>'+ (empty?'Chưa có lượt check-in':'Hôm nay')+'</h3><p>'+(empty?'Nhân viên hãy check-in để cập nhật dữ liệu.':'Tổng quan trạng thái chấm công hiện tại.')+'</p><div class="simple-legend">'+legend+'</div></div></div>';
}
function legacyPayrollColumns(data){
 if(!data||!data.length)return '<div class="payroll-empty"><svg viewBox="0 0 120 80" aria-hidden="true"><rect x="18" y="42" width="16" height="20" rx="3"></rect><rect x="52" y="28" width="16" height="34" rx="3"></rect><rect x="86" y="50" width="16" height="12" rx="3"></rect><path d="M10 63h100"></path></svg><b>Chưa có dữ liệu quỹ lương</b><span>Chốt kỳ lương đầu tiên để xem biểu đồ</span></div>';
 var values=data.map(function(item){return Number(item.net)||0}),rawMin=Math.min.apply(null,values.concat([0])),rawMax=Math.max.apply(null,values.concat([0])),rawRange=Math.max(rawMax-rawMin,1),rough=rawRange/5,power=Math.pow(10,Math.floor(Math.log10(rough))),normalized=rough/power,niceFactor=normalized<=1?1:normalized<=2?2:normalized<=2.5?2.5:normalized<=5?5:10,stepValue=niceFactor*power,minValue=Math.floor(rawMin/stepValue)*stepValue,maxValue=Math.ceil(rawMax/stepValue)*stepValue,range=maxValue-minValue||1,ticks=[];
 for(var tick=minValue;tick<=maxValue+stepValue*.01;tick+=stepValue)ticks.push(tick);
 var h=300,top=24,bottom=264,plotHeight=bottom-top,w=Math.max(760,data.length*180),left=24,right=w-20,cell=(right-left)/data.length,zeroY=top+(maxValue/range)*plotHeight,barWidth=Math.max(44,Math.min(56,cell*.25));
 var grid=ticks.map(function(tick){var y=top+(maxValue-tick)/range*plotHeight,isZero=Math.abs(tick)<.001;return '<line class="pay-grid-line'+(isZero?' zero':'')+'" x1="0" y1="'+y.toFixed(2)+'" x2="'+w+'" y2="'+y.toFixed(2)+'"></line>'}).join('');
 var axis=ticks.reverse().map(function(tick){var label=Math.abs(tick)>=1000000?(tick/1000000).toLocaleString('vi-VN',{maximumFractionDigits:1})+' tr':fmt(tick);return '<span style="top:'+((maxValue-tick)/range*plotHeight+top)+'px">'+esc(label)+'</span>'}).join('');
 var points=[],marks=data.map(function(item,i){var value=Number(item.net)||0,x=left+cell*(i+.5),y=value>=0?zeroY-(value/range*plotHeight):zeroY,height=Math.abs(value)/range*plotHeight,month=String(item.month||''),label=month.length>=7?'Tháng '+month.slice(5,7):month,shortValue=(Math.abs(value)/1000000).toLocaleString('vi-VN',{maximumFractionDigits:1})+' tr',prev=i?values[i-1]:0,change=prev?((value-prev)/Math.abs(prev)*100):null,changeText=change===null?'Kỳ đầu tiên':(change>=0?'+':'')+Math.round(change)+'% so với kỳ trước';points.push({x:x,y:value>=0?y:zeroY-height,value:value});var path=value>=0?'M '+(x-barWidth/2)+' '+(y+8)+' Q '+(x-barWidth/2)+' '+y+' '+(x-barWidth/2+8)+' '+y+' L '+(x+barWidth/2-8)+' '+y+' Q '+(x+barWidth/2)+' '+y+' '+(x+barWidth/2)+' '+(y+8)+' L '+(x+barWidth/2)+' '+zeroY+' L '+(x-barWidth/2)+' '+zeroY+' Z':'M '+(x-barWidth/2)+' '+zeroY+' L '+(x+barWidth/2)+' '+zeroY+' L '+(x+barWidth/2)+' '+(zeroY+height-8)+' Q '+(x+barWidth/2)+' '+(zeroY+height)+' '+(x+barWidth/2-8)+' '+(zeroY+height)+' L '+(x-barWidth/2+8)+' '+(zeroY+height)+' Q '+(x-barWidth/2)+' '+(zeroY+height)+' '+(x-barWidth/2)+' '+(zeroY+height-8)+' Z';var tipY=value>=0?Math.max(4,y-62):Math.min(h-70,zeroY+height+12);return '<g class="simple-column"><path class="pay-bar '+(value<0?'negative':'positive')+'" d="'+path+'"><title>'+esc(label+': '+fmt(value)+' đ')+'</title></path><text class="pay-value" x="'+x+'" y="'+(value>=0?y-10:zeroY+height+18)+'">'+(value<0?'-':'')+shortValue+'</text>'+(value<0?'<text class="pay-negative-note" x="'+x+'" y="'+(zeroY+height+31)+'">Cần kiểm tra</text>':'')+'<text class="pay-month" x="'+x+'" y="289">'+esc(label)+'</text><g class="pay-tooltip"><rect x="'+(x-86)+'" y="'+tipY+'" width="172" height="48" rx="8"></rect><path d="M '+(x-6)+' '+(value>=0?tipY+48:tipY)+' l 6 6 6 -6"></path><text x="'+x+'" y="'+(tipY+19)+'">'+esc(label)+'</text><text x="'+x+'" y="'+(tipY+36)+'">'+esc(fmt(value)+' đ · '+changeText)+'</text></g><rect class="pay-hit-area" x="'+(x-cell/2)+'" y="0" width="'+cell+'" height="300"></rect></g>'}).join('');
 var trend=points.map(function(point,i){return(i?'L ':'M ')+point.x.toFixed(1)+' '+point.y.toFixed(1)}).join('');
 return '<div class="payroll-chart"><div class="payroll-frame"><div class="payroll-yaxis">'+axis+'</div><div class="payroll-scroll"><svg viewBox="0 0 '+w+' '+h+'" style="'+(data.length>6?'width:'+w+'px;':'')+'" role="img" aria-label="Quỹ lương thực nhận theo kỳ"><defs><linearGradient id="payPositiveGradient" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#2d9cdb"></stop><stop offset="100%" stop-color="#1a73b8"></stop></linearGradient></defs>'+grid+'<line class="pay-zero-line" x1="0" y1="'+zeroY+'" x2="'+w+'" y2="'+zeroY+'"></line><path class="pay-trend" d="'+trend+'"></path>'+marks+'</svg></div></div><div class="payroll-caption"><span><i class="pay-legend positive"></i>Thực nhận</span><span><i class="pay-legend negative"></i>Âm / bất thường</span><label><input type="checkbox" checked onchange="this.closest(\'.payroll-chart\').classList.toggle(\'trend-off\',!this.checked)"> Đường xu hướng</label></div></div>';
}
function payrollColumns(data) {
 if (!data || !data.length) return '<div class="payroll-empty"><svg viewBox="0 0 120 80" aria-hidden="true"><rect x="18" y="42" width="16" height="20" rx="3"></rect><rect x="52" y="28" width="16" height="34" rx="3"></rect><rect x="86" y="50" width="16" height="12" rx="3"></rect><path d="M10 63h100"></path></svg><b>Chưa có dữ liệu quỹ lương</b><span>Chốt kỳ lương đầu tiên để xem biểu đồ</span></div>';
 var values = data.map(function (item) { return Number(item.net) || 0; });
 var rawMin = Math.min.apply(null, values.concat([0]));
 var rawMax = Math.max.apply(null, values.concat([0]));
 var rawRange = Math.max(rawMax - rawMin, 1);
 var roughStep = rawRange / 4;
 var power = Math.pow(10, Math.floor(Math.log10(roughStep)));
 var normalized = roughStep / power;
 var factor = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
 var step = factor * power;
 var minValue = Math.floor(rawMin / step) * step;
 var maxValue = Math.ceil(rawMax / step) * step;
 if (minValue === maxValue) maxValue = minValue + step;
 var range = maxValue - minValue;
 var h = 300, top = 24, bottom = 264, plotHeight = bottom - top;
 var w = Math.max(760, data.length * 180), left = 22, right = w - 22;
 var cell = (right - left) / data.length;
 var zeroY = top + (maxValue / range) * plotHeight;
 var barWidth = Math.min(56, Math.max(44, cell * .25));
 var ticks = [];
 for (var tick = minValue; tick <= maxValue + step * .01; tick += step) ticks.push(tick);
 function axisLabel(value) {
   if (Math.abs(value) >= 1000000) return (value / 1000000).toLocaleString('vi-VN', { maximumFractionDigits: 1 }) + ' tr';
   return fmt(value);
 }
 var grid = ticks.map(function (tick) {
   var y = top + (maxValue - tick) / range * plotHeight;
   return '<line class="pay-grid-line' + (Math.abs(tick) < .001 ? ' zero' : '') + '" x1="0" y1="' + y.toFixed(2) + '" x2="' + w + '" y2="' + y.toFixed(2) + '"></line>';
 }).join('');
 var axis = ticks.slice().reverse().map(function (tick) {
   var y = top + (maxValue - tick) / range * plotHeight;
   return '<span style="top:' + y.toFixed(2) + 'px">' + esc(axisLabel(tick)) + '</span>';
 }).join('');
 var marks = data.map(function (item, index) {
   var value = Number(item.net) || 0;
   var x = left + cell * (index + .5);
   var height = Math.abs(value) / range * plotHeight;
   var y = value >= 0 ? zeroY - height : zeroY;
   var month = String(item.month || '');
   var label = month.length >= 7 ? 'Tháng ' + month.slice(5, 7) : month;
   var shortValue = (Math.abs(value) / 1000000).toLocaleString('vi-VN', { maximumFractionDigits: 1 }) + ' tr';
   var x1 = x - barWidth / 2, x2 = x + barWidth / 2;
   var path = value >= 0
     ? 'M ' + x1 + ' ' + (y + 8) + ' Q ' + x1 + ' ' + y + ' ' + (x1 + 8) + ' ' + y + ' L ' + (x2 - 8) + ' ' + y + ' Q ' + x2 + ' ' + y + ' ' + x2 + ' ' + (y + 8) + ' L ' + x2 + ' ' + zeroY + ' L ' + x1 + ' ' + zeroY + ' Z'
     : 'M ' + x1 + ' ' + zeroY + ' L ' + x2 + ' ' + zeroY + ' L ' + x2 + ' ' + (y + height - 8) + ' Q ' + x2 + ' ' + (y + height) + ' ' + (x2 - 8) + ' ' + (y + height) + ' L ' + (x1 + 8) + ' ' + (y + height) + ' Q ' + x1 + ' ' + (y + height) + ' ' + x1 + ' ' + (y + height - 8) + ' Z';
   var valueY = value >= 0 ? Math.max(15, y - 9) : Math.min(h - 42, y + height + 17);
   return '<g class="simple-column"><path class="pay-bar ' + (value < 0 ? 'negative' : 'positive') + '" d="' + path + '"><title>' + esc(label + ': ' + fmt(value) + ' đ') + '</title></path><text class="pay-value" x="' + x + '" y="' + valueY + '">' + (value < 0 ? '-' : '') + shortValue + '</text>' + (value < 0 ? '<text class="pay-negative-note" x="' + x + '" y="' + (valueY + 14) + '">Cần kiểm tra</text>' : '') + '<text class="pay-month" x="' + x + '" y="289">' + esc(label) + '</text></g>';
 }).join('');
 return '<div class="payroll-chart"><div class="payroll-frame"><div class="payroll-yaxis">' + axis + '</div><div class="payroll-scroll"><svg viewBox="0 0 ' + w + ' ' + h + '" style="' + (data.length > 6 ? 'width:' + w + 'px;' : '') + '" role="img" aria-label="Quỹ lương thực nhận theo kỳ"><defs><linearGradient id="payPositiveGradientSimple" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#2d9cdb"></stop><stop offset="100%" stop-color="#1a73b8"></stop></linearGradient></defs>' + grid + '<line class="pay-zero-line" x1="0" y1="' + zeroY.toFixed(2) + '" x2="' + w + '" y2="' + zeroY.toFixed(2) + '"></line>' + marks + '</svg></div></div><div class="payroll-caption"><span><i class="pay-legend positive"></i>Thực nhận</span><span><i class="pay-legend negative"></i>Âm / bất thường</span></div></div>';
}
function stTag(s) {
  var c = { 'Đã duyệt': 't-ok', 'Chờ duyệt': 't-wa', 'Chờ quản lý': 't-wa', 'Chờ HR': 't-wa', 'Từ chối': 't-bad', 'Đã hủy': 't-off', 'Đã chốt': 't-ok', 'Nháp': 't-wa' }[s];
  return '<span class="tag ' + (c || '') + '">' + esc(s) + '</span>';
}
function bars(list, fmtVal) {
  var max = Math.max.apply(null, list.map(function (x) { return x.v; }).concat([1])), total = list.reduce(function (sum, x) { return sum + Number(x.v || 0); }, 0);
  return list.map(function (x) {
    var percent = total ? Math.round(Number(x.v || 0) / total * 100) : 0;
    return '<div class="brow"><span class="bl">' + esc(x.n) + '<small>' + percent + '% tổng số</small></span><span class="trk"><i style="width:' + Math.max(3, Math.round(x.v / max * 100)) + '%"></i></span><b>' + (fmtVal ? fmtVal(x.v) : x.v) + '</b></div>';
  }).join('') + (list.length === 1 && list[0].n === 'Chưa phân bổ' ? '<p class="mut">Hãy gán phòng ban cho nhân viên để theo dõi chi tiết hơn.</p>' : '');
}

/* ================= TỔNG QUAN ================= */
function vDashSimple(d, attendanceMode, supplemental) {
  var h = '', now = new Date(), hr = now.getHours();
  var hello = hr < 11 ? 'Chào buổi sáng' : hr < 14 ? 'Chào buổi trưa' : hr < 18 ? 'Chào buổi chiều' : 'Chào buổi tối';
  var dowName = ['Chủ nhật', 'Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy'][now.getDay()];
  var sub = dowName + ', ' + dmy(d.today) + '/' + d.today.slice(0, 4) + (d.pending_for_me ? '. Có ' + d.pending_for_me + ' đơn nghỉ đang chờ bạn duyệt' : '');
  var monthSummary = supplemental && supplemental.summary ? supplemental.summary : {};
  var progressTotal = me.role === 'employee' ? Number(monthSummary.std_days || 0) : Number(d.headcount || 0);
  var progressDone = me.role === 'employee'
    ? Number(monthSummary.present || 0) + Number(monthSummary.paid_leave || 0)
    : Number(d.present_today || 0);
  var progressRatio = progressTotal ? Math.min(100, Math.round(progressDone / progressTotal * 100)) : 0;
  var progressCirc = 263.89;
  var chk = '';
  if (d.my_today) {
    var t = d.my_today;
    chk = '<div class="chk"><div><small>' + ico('clock') + 'Chấm công hôm nay</small><b>' +
      (t.check_in ? 'Vào ' + t.check_in + (t.check_out ? ' · Ra ' + t.check_out : '') : 'Chưa check-in') + '</b></div>' + dashboardCheckButtons(t, attendanceMode.mode, false) + '</div>';
  }
  if (attendanceMode.mode === 'emergency') h += '<div class="card simple-emergency"><b>Đang bật chế độ chấm công khẩn cấp</b><p class="mut">Bạn có thể chấm công bằng tay trong thời gian được Admin cho phép.</p></div>';
  h += '<section class="hero"><button class="notify-bell" id="notifyBell" onclick="go(\'notifications\')" aria-label="Mở thông báo" title="Thông báo">' + ico('bell') + '</button><div class="hero-copy"><div class="eyebrow">' + esc(ROLES[me.role] || 'HRM') + ' · HÔM NAY</div><h1>' + hello + ', ' + esc(me.name.trim().split(/\s+/).pop()) + '</h1><p>' + esc(sub) + '</p>' + (chk || '') + '</div><div class="hero-side"><div class="hero-clock"><span class="hero-clock-label">Giờ hiện tại</span><strong id="dashboardClock">--:--:--</strong></div><div class="hero-progress"><svg viewBox="0 0 100 100" role="img" aria-label="Tiến độ tháng"><circle class="progress-track" cx="50" cy="50" r="42"></circle><circle class="progress-value" cx="50" cy="50" r="42" stroke-dasharray="' + (progressCirc * progressRatio / 100).toFixed(2) + ' ' + progressCirc + '"></circle></svg><div><strong>' + progressRatio + '%</strong><span>' + progressDone + '/' + progressTotal + ' ngày</span></div></div></div></section>';
  var k = '';
  if (me.role === 'manager' && d.headcount !== undefined) {
    k += kpi('Nhân sự', d.headcount, '', 'people') + kpi('Đi làm hôm nay', d.present_today, '', 'check') + kpi('Nghỉ phép hôm nay', d.on_leave_today, '', 'leave') + kpi('Mới vào 30 ngày', d.new_hires_30d, '', 'spark');
    k += kpi('Đơn chờ tôi duyệt', d.pending_for_me, '', 'doc');
  }
  if (d.my_leave) k += kpi('Phép năm còn lại', d.my_leave.remaining, 'đã dùng ' + d.my_leave.used + ' / ' + d.my_leave.quota, 'leave') + kpi('Đơn của tôi đang chờ', d.my_pending, '', 'hourglass');
  if (k) h += '<div class="kpis">' + k + '</div>';

  var today = d.today || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
  if (me.role === 'employee' && d.my_leave) {
    var monthSummary = supplemental.summary || {}, credited = Number(monthSummary.present || 0) + Number(monthSummary.paid_leave || 0), standard = Number(monthSummary.std_days || 0), progress = standard ? Math.min(100, Math.round(credited / standard * 100)) : 0;
    h += '<div class="dash-grid"><section class="dash-panel"><h2>Chấm công tháng ' + thisMonth() + '</h2><div class="mut">' + credited + ' / ' + standard + ' ngày công được ghi nhận</div><div class="dash-progress"><i style="width:' + progress + '%"></i></div><div class="dash-stats"><div class="dash-stat"><b>' + Number(monthSummary.present || 0) + '</b><small>Ngày đi làm</small></div><div class="dash-stat"><b>' + Number(monthSummary.paid_leave || 0) + '</b><small>Nghỉ có lương</small></div><div class="dash-stat"><b>' + Number(monthSummary.absent || 0) + '</b><small>Ngày vắng</small></div></div></section><section class="dash-panel"><h2>Lối tắt</h2><div class="dash-shortcuts"><button class="dash-shortcut" onclick="go(\'att\')">' + ico('clock') + 'Bảng công</button><button class="dash-shortcut" onclick="go(\'leave\')">' + ico('leave') + 'Đơn nghỉ phép</button><button class="dash-shortcut" onclick="go(\'overtime\')">' + ico('clock') + 'Đề nghị tăng ca</button><button class="dash-shortcut" onclick="go(\'pay\')">' + ico('pay') + 'Phiếu lương</button></div></section></div>';
    var myToday = d.my_today || {};
    h += '<div class="simple-extra-grid"><section class="simple-info-card"><h2>Ngày của tôi</h2><div class="simple-metric-list">' +
      '<div class="simple-metric-row"><span>Giờ vào</span><strong>' + esc(myToday.check_in || 'Chưa ghi nhận') + '</strong></div>' +
      '<div class="simple-metric-row"><span>Giờ ra</span><strong>' + esc(myToday.check_out || 'Chưa ghi nhận') + '</strong></div>' +
      '<div class="simple-metric-row"><span>Phép năm còn lại</span><strong>' + fmt(d.my_leave.remaining || 0) + ' ngày</strong></div>' +
      '</div></section><section class="simple-info-card"><h2>Tóm tắt tháng này</h2><div class="simple-metric-list">' +
      '<div class="simple-metric-row"><span>Ngày công</span><strong>' + fmt(monthSummary.present || 0) + '</strong></div>' +
      '<div class="simple-metric-row"><span>Nghỉ có lương</span><strong>' + fmt(monthSummary.paid_leave || 0) + '</strong></div>' +
      '<div class="simple-metric-row"><span>Ngày vắng</span><strong>' + fmt(monthSummary.absent || 0) + '</strong></div>' +
      '</div></section></div>';
  } else if (me.role === 'manager') {
    var pendingLeave = supplemental[0].filter(function (row) { return row.can_decide; }).map(function (row) { return { type: 'Nghỉ phép', name: row.name, description: row.from_date + (row.to_date !== row.from_date ? ' → ' + row.to_date : ''), href: 'leave', date: row.from_date }; });
    var pendingOvertime = supplemental[1].filter(function (row) { return row.can_decide; }).map(function (row) { return { type: 'Tăng ca', name: row.name, description: row.date + ' · ' + row.hours + ' giờ', href: 'overtime', date: row.date }; });
    var pendingRows = pendingLeave.concat(pendingOvertime).sort(function (a, b) { return a.date.localeCompare(b.date); }).slice(0, 5), pendingCount = pendingLeave.length + pendingOvertime.length;
    h += '<div class="dash-grid"><section class="dash-panel"><h2>Cần bạn xử lý <span class="mut">(' + pendingCount + ')</span></h2>' + (pendingRows.length ? '<div class="dash-list">' + pendingRows.map(function (row) { return '<div class="dash-row"><div class="dash-row-main"><b>' + esc(row.type) + ' · ' + esc(row.name) + '</b><small>' + esc(row.description) + '</small></div><button class="btn g s" onclick="go(\'' + row.href + '\')">Mở</button></div>'; }).join('') + '</div>' : '<p class="mut">Hiện không có đơn nghỉ hoặc tăng ca cần bạn duyệt.</p>') + '</section><section class="dash-panel"><h2>Truy cập nhanh</h2><div class="dash-shortcuts"><button class="dash-shortcut" onclick="go(\'att\')">' + ico('clock') + 'Bảng chấm công</button><button class="dash-shortcut" onclick="go(\'leave\')">' + ico('leave') + 'Đơn nghỉ phép</button><button class="dash-shortcut" onclick="go(\'overtime\')">' + ico('clock') + 'Đơn tăng ca</button><button class="dash-shortcut" onclick="go(\'emps\')">' + ico('people') + 'Hồ sơ nhân viên</button></div></section></div>';
    var approvedLeaves = supplemental[0].filter(function (row) { return row.status === 'Đã duyệt' && row.to_date >= today; }).sort(function (a, b) { return a.from_date.localeCompare(b.from_date); }).slice(0, 4);
    var notRecorded = Math.max(0, Number(d.headcount || 0) - Number(d.present_today || 0) - Number(d.on_leave_today || 0));
    h += '<div class="simple-extra-grid"><section class="simple-info-card"><h2>Đội nhóm hôm nay</h2><div class="simple-metric-list">' +
      '<div class="simple-metric-row"><span>Đã ghi nhận đi làm</span><strong>' + fmt(d.present_today || 0) + ' / ' + fmt(d.headcount || 0) + '</strong></div>' +
      '<div class="simple-metric-row"><span>Đi muộn</span><strong class="simple-warning">' + fmt(d.late_today || 0) + '</strong></div>' +
      '<div class="simple-metric-row"><span>Chưa ghi nhận</span><strong>' + fmt(notRecorded) + '</strong></div>' +
      '</div></section><section class="simple-info-card"><h2>Lịch nghỉ sắp tới</h2>' +
      (approvedLeaves.length ? approvedLeaves.map(function (row) { return '<div class="simple-item"><span><b>' + esc(row.name) + '</b><small>' + esc(row.type || 'Nghỉ phép') + '</small></span><strong>' + esc(row.from_date) + (row.to_date !== row.from_date ? ' → ' + esc(row.to_date) : '') + '</strong></div>'; }).join('') : '<p class="mut">Chưa có lịch nghỉ đã duyệt sắp tới.</p>') +
      '</section></div>';
  }
  $('v').className = 'dashboard-simple';
  $('v').innerHTML = h || '<p class="mut">Chưa có dữ liệu.</p>';
  startDashboardClock();
  animateDashboardCounters();
}

async function vDash() {
  var d = await api('/dashboard'), h = '';
  var attendanceMode = await api('/attendance-mode').catch(function () { return { mode: 'face_required', reason: '', until: null }; });
  var supplemental = me.role === 'employee'
    ? await api('/attendance/month?month=' + thisMonth()).then(function(rows){return rows[0]?api('/attendance/month/'+rows[0].employee_id+'?month='+thisMonth()):{summary:{},days:[]}})
    : await Promise.all([api('/leave'), api('/overtime')]);
  if (me.role === 'employee' || me.role === 'manager') return vDashSimple(d, attendanceMode, supplemental);
  var now = new Date(), hr = now.getHours();
  var hello = hr < 11 ? 'Chào buổi sáng' : hr < 14 ? 'Chào buổi trưa' : hr < 18 ? 'Chào buổi chiều' : 'Chào buổi tối';
  var dowName = ['Chủ nhật', 'Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy'][now.getDay()];
  var sub = dowName + ', ' + dmy(d.today) + '/' + d.today.slice(0, 4) + (d.pending_for_me ? '. Có ' + d.pending_for_me + ' đơn nghỉ đang chờ bạn duyệt' : '');
  var chk = '';
  if (d.my_today) {
    var t = d.my_today;
    chk = '<div class="chk"><div><small>' + ico('clock') + 'Chấm công hôm nay</small><b>' +
      (t.check_in ? 'Vào ' + t.check_in + (t.check_out ? ' · Ra ' + t.check_out : '') : 'Chưa check-in') + '</b></div>' + dashboardCheckButtons(t, attendanceMode.mode, false) + '</div>';
  }
  if (me.role !== 'admin' && me.role !== 'hr' && attendanceMode.mode === 'emergency') {
    h += '<div class="card" style="border-left:4px solid var(--wa);margin-bottom:12px"><b>Đang bật chế độ chấm công khẩn cấp</b><p class="mut">Bạn có thể chấm công bằng tay trong thời gian được Admin cho phép. Bản ghi sẽ được đánh dấu để HR rà soát.</p></div>';
  }
  var totalPeople=Math.max(0,Number(d.headcount||0)),checkedIn=Math.min(totalPeople,Math.max(0,Number(d.present_today||0))),ratio=totalPeople?Math.round(checkedIn/totalPeople*100):0,circ=263.89;
  h += '<section class="hero"><div class="hero-copy"><div class="eyebrow">'+esc(ROLES[me.role]||'HRM')+' · HÔM NAY</div><h1>' + hello + ', ' + esc(me.name.trim().split(/\s+/).pop()) + '</h1><p>' + esc(sub) + '</p>' + (chk || '') + '</div><div class="hero-side"><div class="hero-clock"><span class="hero-clock-label">Giờ hiện tại</span><strong id="dashboardClock">--:--:--</strong></div><div class="hero-progress"><svg viewBox="0 0 100 100" role="img" aria-label="Tỷ lệ đi làm hôm nay"><circle class="progress-track" cx="50" cy="50" r="42"></circle><circle class="progress-value" cx="50" cy="50" r="42" stroke-dasharray="'+(circ*ratio/100).toFixed(2)+' '+circ+'"></circle></svg><div><strong>'+ratio+'%</strong><span>'+checkedIn+'/'+totalPeople+' đi làm</span></div></div></div></section>';
  h = h.replace('<section class="hero">', '<section class="hero"><button class="notify-bell" id="notifyBell" onclick="go(\'notifications\')" aria-label="Mở thông báo" title="Thông báo">' + ico('bell') + '</button>');
  var k = '';
  if (d.headcount !== undefined) {
    k += kpi('Nhân sự', d.headcount, '', 'people') + kpi('Đi làm hôm nay', d.present_today, '', 'check') + kpi('Nghỉ phép hôm nay', d.on_leave_today, '', 'leave') + kpi('Mới vào 30 ngày', d.new_hires_30d, '', 'spark');
  }
  if (d.pending_for_me !== undefined) k += kpi('Đơn chờ tôi duyệt', d.pending_for_me, '', 'doc');
  if (d.my_leave) k += kpi('Phép năm còn lại', d.my_leave.remaining, 'đã dùng ' + d.my_leave.used + ' / ' + d.my_leave.quota, 'leave') + kpi('Đơn của tôi đang chờ', d.my_pending, '', 'hourglass');
  if (k) h += '<div class="kpis">' + k + '</div>';
  if(me.role==='employee'&&d.my_leave){
    var monthSummary=supplemental.summary||{}, credited=Number(monthSummary.present||0)+Number(monthSummary.paid_leave||0), standard=Number(monthSummary.std_days||0);
    var progress=standard?Math.min(100,Math.round(credited/standard*100)):0;
    h+='<div class="dash-grid"><section class="dash-panel"><h2>Chấm công tháng '+thisMonth()+'</h2>'+
      '<div class="mut">'+credited+' / '+standard+' ngày công được ghi nhận</div><div class="dash-progress"><i style="width:'+progress+'%"></i></div><div class="heatmap-title"><b>Lịch chấm công tháng</b><span>'+progress+'% hoàn thành</span></div>'+attendanceHeatmap(supplemental.days,thisMonth())+
      '<div class="dash-stats"><div class="dash-stat"><b>'+Number(monthSummary.present||0)+'</b><small>Ngày đi làm</small></div>'+
      '<div class="dash-stat"><b>'+Number(monthSummary.paid_leave||0)+'</b><small>Nghỉ có lương</small></div>'+
      '<div class="dash-stat"><b>'+Number(monthSummary.absent||0)+'</b><small>Ngày vắng</small></div></div></section>'+
      '<section class="dash-panel"><h2>Lối tắt</h2><div class="dash-shortcuts">'+
      '<button class="dash-shortcut" onclick="go(&quot;att&quot;)">'+ico('clock')+'Bảng công</button>'+
      '<button class="dash-shortcut" onclick="go(&quot;leave&quot;)">'+ico('leave')+'Đơn nghỉ phép</button>'+
      '<button class="dash-shortcut" onclick="go(&quot;overtime&quot;)">'+ico('clock')+'Đề nghị tăng ca</button>'+
      '<button class="dash-shortcut" onclick="go(&quot;pay&quot;)">'+ico('pay')+'Phiếu lương</button></div></section></div>';
  }else if(me.role!=='employee'){
    var pendingLeave=supplemental[0].filter(function(row){return row.can_decide}).map(function(row){return{type:'Nghỉ phép',name:row.name,description:row.from_date+(row.to_date!==row.from_date?' → '+row.to_date:''),href:'leave',date:row.from_date,id:row.id}});
    var pendingOvertime=supplemental[1].filter(function(row){return row.can_decide}).map(function(row){return{type:'Tăng ca',name:row.name,description:row.date+' · '+row.hours+' giờ',href:'overtime',date:row.date,id:row.id}});
    var pendingRows=pendingLeave.concat(pendingOvertime).sort(function(a,b){return a.date.localeCompare(b.date)}).slice(0,5);
    var pendingCount=pendingLeave.length+pendingOvertime.length;
    h+='<div class="role-pulse"><div><span class="role-pulse-label">Đội nhóm hôm nay</span><strong>'+fmt(d.present_today||0)+' <small>/ '+fmt(d.headcount||0)+' đi làm</small></strong></div><div class="pulse-item"><i class="pulse-dot late"></i><span>Đi muộn</span><b>'+fmt(d.late_today||0)+'</b></div><div class="pulse-item"><i class="pulse-dot leave"></i><span>Nghỉ phép</span><b>'+fmt(d.on_leave_today||0)+'</b></div></div>';
    h+='<div class="dash-grid"><section class="dash-panel inbox-panel"><h2>Cần bạn xử lý <span class="mut">('+pendingCount+(pendingCount>=500?'+':'')+')</span></h2>'+
      (pendingRows.length?'<div class="dash-list">'+pendingRows.map(function(row){var leaveRow=row.href==='leave';return'<div class="dash-row inbox-row"><div class="inbox-avatar">'+avatar(row.name)+'</div><div class="dash-row-main"><span class="inbox-type '+(leaveRow?'leave':'overtime')+'">'+esc(row.type)+'</span><b>'+esc(row.name)+'</b><small>'+esc(row.description)+'</small></div><div class="dash-actions">'+(leaveRow?'<button class="btn s inbox-approve" onclick="lvOk('+row.id+')">Duyệt</button><button class="btn r s" onclick="lvNo('+row.id+')">Từ chối</button>':'<button class="btn s inbox-approve" onclick="otDecide('+row.id+',\'approve\')">Duyệt</button><button class="btn r s" onclick="otDecide('+row.id+',\'reject\')">Từ chối</button>')+'</div></div>'}).join('')+'</div>':'<div class="empty-state"><div class="empty-art">✓</div><p>Hộp thư đã sạch.</p><small>Không có đơn nào cần bạn xử lý.</small></div>')+
      '</section><section class="dash-panel"><h2>Truy cập nhanh</h2><div class="dash-shortcuts">'+
      '<button class="dash-shortcut" onclick="go(&quot;att&quot;)">'+ico('clock')+'Bảng chấm công</button>'+
      '<button class="dash-shortcut" onclick="go(&quot;leave&quot;)">'+ico('leave')+'Đơn nghỉ phép</button>'+
      '<button class="dash-shortcut" onclick="go(&quot;overtime&quot;)">'+ico('clock')+'Đơn tăng ca</button>'+
      '<button class="dash-shortcut" onclick="go(&quot;emps&quot;)">'+ico('people')+'Hồ sơ nhân viên</button></div></section></div>';
  }
  if (d.by_department && d.by_department.length) {
    h += '<div class="grid"><div class="card"><h2>Nhân sự theo phòng ban</h2>' + bars(d.by_department.map(function (x) { return { n: x.name, v: x.count }; })) + '</div>' +
      '<div class="card"><h2>Theo trạng thái</h2>' + bars(d.by_status.map(function (x) { return { n: x.name, v: x.count }; })) + '</div></div>';
  }
  if(d.headcount!==undefined){
    var late=Number(d.late_today||0),present=Number(d.present_today||0),leave=Number(d.on_leave_today||0);
    var onTime=Math.max(0,present-late),notRecorded=Math.max(0,Number(d.headcount)-onTime-late-leave);
    h+='<div class="card"><h2>Tình hình chấm công hôm nay</h2>'+doughnutChart([
      {name:'Đi làm đúng giờ',value:onTime},{name:'Đi muộn',value:late},{name:'Nghỉ phép',value:leave},{name:'Chưa ghi nhận',value:notRecorded}
    ],d.headcount)+'</div>';
  }
  if (d.payroll_trend) {
    h += '<div class="card payroll-card"><h2>Quỹ lương thực nhận (các kỳ đã chốt)<span class="chart-legend"><i class="pay-legend positive"></i>Thực nhận <i class="pay-legend negative"></i>Âm</span></h2>' + payrollColumns(d.payroll_trend) + '</div>';
  }
  $('v').className = (me.role === 'admin' || me.role === 'hr') ? '' : 'dashboard-simple';
  $('v').innerHTML = h || '<p class="mut">Chưa có dữ liệu.</p>';startDashboardClock();animateDashboardCounters();
}
async function doCheck(k) { try { await api('/attendance/' + k, 'POST'); toast(k==='check-in'?'Đã check-in thành công':'Đã check-out thành công','success'); render(); } catch (e) { fail(e); } }
// Bấm Check-in/Check-out trên trang Tổng quan mở thẳng tab camera để quét mặt (trừ khi đang bật chế độ khẩn cấp).
function dashboardCheckButtons(t, mode, isSimple) {
  if (t.check_in && t.check_out) return '<span class="tag t-ok">Đã xong hôm nay</span>';
  var action = !t.check_in ? 'check-in' : 'check-out';
  var label = !t.check_in ? 'Check-in' : 'Check-out';
  var onclick = mode !== 'emergency' ? 'go(\'kiosk\')' : 'doCheck(\'' + action + '\')';
  return '<button class="btn acc" onclick="' + onclick + '">' + label + '</button>';
}

/* ================= CHẤM CÔNG ================= */
async function vAtt() {
  var h = '<div class="bar"><input type="month" style="width:auto;flex:none" value="' + attM + '" onchange="if(this.value){attM=this.value;attEmp=null;attPage=1;render()}">' +
    (!attEmp ? '<input id="attSearch" placeholder="Tìm tên, mã nhân viên hoặc phòng ban..." value="' + esc(attQ) + '" oninput="filterRender(\'attSearch\',\'attQ\',\'attPage\')">' : '') +
    (!attEmp&&me.role!=='employee'?'<select style="width:auto" onchange="attDept=this.value;attPage=1;render()"><option value="">Tất cả phòng ban</option>'+depts.map(function(d){return '<option value="'+d.id+'"'+(String(d.id)===attDept?' selected':'')+'>'+esc(d.name)+'</option>'}).join('')+'</select>':'')+
    '<button class="btn g" onclick="downloadCsv(\'/attendance/export?month=' + attM + (attDept?'&department_id='+encodeURIComponent(attDept):'') + '\').catch(fail)">Xuất CSV</button>' +
    (mng() ? '<button class="btn g" onclick="attImp()">Import file chấm công</button>' : '') +
    (mng() ? '<button class="btn" onclick="attBulkShift()">Xếp lịch ca nhanh</button>' : '') + '</div>';
  var l = [];
  var manualPending = mng() ? await api('/attendance/manual-requests?status=pending').catch(function () { return []; }) : [];
  if (!attEmp) {
    l = await api('/attendance/month?month=' + attM + (attDept?'&department_id='+encodeURIComponent(attDept):''));
    if (me.role === 'employee' && l.length === 1) attEmp = l[0].employee_id;
  }
  if (attEmp) {
    var r = await api('/attendance/month/' + attEmp + '?month=' + attM), s = r.summary;
    var shiftData = await api('/attendance/shifts?month=' + attM).catch(function () { return { shifts: [], defaults: [], overrides: [] }; });
    h += '<div class="card"><h2>' + esc(r.employee.name) + ' <span class="mut">(' + esc(r.employee.code) + ') · tháng ' + attM.slice(5) + '/' + attM.slice(0, 4) + '</span></h2>' +
      '<div class="kpis">' + kpi('Công chuẩn', s.std_days, '', 'logs') + kpi('Đi làm', s.present, '', 'check') + kpi('Nghỉ phép', s.paid_leave, '', 'leave') + kpi('Nghỉ không lương', s.unpaid_leave, '', 'sun') + kpi('Vắng', s.absent, '', 'doc') + kpi('Đi muộn', s.late, '', 'clock') + kpi('OT thực tế', s.ot_hours || 0, 'giờ', 'clock') + '</div>' +
      (me.role !== 'employee' ? '<button class="btn g s" onclick="attEmp=null;render()">← Danh sách</button>' : '') +
      '<div class="tw" style="margin-top:10px"><table><tr><th>Ngày</th><th>Ca</th><th>Giờ vào</th><th>Giờ ra</th><th>Số giờ</th><th>OT (giờ)</th><th>Trạng thái</th><th></th></tr>' +
      r.days.map(function (x) {
        var cls = /Vắng/.test(x.status) ? 't-bad' : /muộn|Thiếu/.test(x.status) ? 't-wa' : x.status === 'Đi làm' ? 't-ok' : '';
        return '<tr' + (x.workday ? '' : ' class="dim"') + '><td>' + DOW[x.dow] + ' ' + dmy(x.date) + '</td><td>' + esc(x.shift_name || '') + '</td><td>' + (x.check_in || '') + '</td><td>' + (x.check_out || '') + '</td><td>' + (x.hours != null ? x.hours.toFixed(1) : '') +
          '</td><td>' + (x.ot_hours ? x.ot_hours : '') + '</td><td>' + (x.status ? '<span class="tag ' + cls + '">' + esc(x.status) + '</span>' : '') + (x.note ? ' <span class="mut">' + esc(x.note) + '</span>' : '') + '</td><td>' +
          (mng() ? '<button class="btn g s" onclick="attEdit(' + r.employee.id + ',\'' + x.date + '\',\'' + (x.check_in || '') + '\',\'' + (x.check_out || '') + '\')">Sửa</button>' : '') + '</td></tr>';
      }).join('') + '</table></div></div>';
    if (mng()) h += attShiftPanel(r.employee.id, shiftData);
  } else {
    var filtered = l.filter(function (row) {
      var query = attQ.trim().toLocaleLowerCase('vi');
      return !query || [row.name, row.code, row.department].some(function (value) { return String(value || '').toLocaleLowerCase('vi').indexOf(query) >= 0; });
    });
    var page = pageData(filtered, attPage, 12);attPage=page.page;
    h += '<div class="card tw"><table><tr><th>Mã</th><th>Họ tên</th><th>Phòng ban</th><th>Công chuẩn</th><th>Đi làm</th><th>Nghỉ phép</th><th>Nghỉ KL</th><th>Vắng</th><th>Đi muộn</th><th>OT (giờ)</th><th></th></tr>' +
      page.items.map(function (x) {
        return '<tr><td class="mut">' + esc(x.code) + '</td><td><div class="who">' + avatar(x.name) + '<b>' + esc(x.name) + '</b></div></td><td>' + esc(x.department || '-') + '</td><td>' + x.std_days + '</td><td>' + x.present + '</td><td>' + x.paid_leave + '</td><td>' + x.unpaid_leave + '</td><td>' +
          (x.absent ? '<span class="tag t-bad">' + x.absent + '</span>' : 0) + '</td><td>' + x.late + '</td><td>' + (x.ot_hours || 0) + '</td><td><button class="btn g s" onclick="attEmp=' + x.employee_id + ';render()">Chi tiết</button></td></tr>';
      }).join('') + (filtered.length ? '' : '<tr><td colspan="11" class="empty">Không tìm thấy nhân viên phù hợp với bộ lọc.</td></tr>') + '</table>' + pageBar(page.page,page.count,page.total,'attendance') + '</div>' +
      '<p class="mut">Quy ước: đi làm từ 4 giờ trở lên = 1 công, dưới 4 giờ = 0,5 công. Giờ ca qua đêm (như 19:00–05:00 hôm sau) tính đúng số giờ thực tế. OT lấy từ giờ hết ca đến lần quét ra cuối và cộng vào ngày bắt đầu ca. Ngày hôm nay chưa tính vắng.</p>';
  }
  if (me.role === 'employee') h += '<div class="card"><h2>Cần hỗ trợ chấm công?</h2><p class="mut">Nếu Kiosk gặp sự cố, bạn có thể gửi yêu cầu để Manager/HR kiểm tra và duyệt.</p><button class="btn" onclick="attManualReq()">Gửi yêu cầu chấm công thủ công</button></div>';
  if (mng() && manualPending.length) h += '<div class="card"><h2>Yêu cầu chấm công thủ công</h2>' + manualPending.map(function (row) { return '<div class="li"><span><b>' + esc(row.employee_name) + ' · ' + esc(row.date) + '</b><small class="mut">' + esc(row.check_in) + (row.check_out ? ' → ' + esc(row.check_out) : '') + ' · ' + esc(row.reason) + '</small></span><span><button class="btn s" onclick="attManualDecision(' + row.id + ',\'approve\')">Duyệt</button> <button class="btn r s" onclick="attManualDecision(' + row.id + ',\'reject\')">Từ chối</button></span></div>'; }).join('') + '</div>';
  $('v').innerHTML = h;
}

function attShiftPanel(employeeId, data) {
  var shifts = data.shifts || [];
  var isHr = me.role === 'admin' || me.role === 'hr';
  var defRow = (data.defaults || []).filter(function (x) { return Number(x.employee_id) === Number(employeeId); })[0];
  var hcShift = shifts.filter(function (s) { return s.code === 'HC'; })[0] || shifts[0];
  var currentDefault = defRow ? Number(defRow.shift_id) : (hcShift ? hcShift.id : 0);
  var opts = function (selected, allowEmpty) {
    return (allowEmpty ? '<option value="">Theo ca mặc định</option>' : '') + shifts.map(function (s) {
      return '<option value="' + s.id + '"' + (Number(s.id) === Number(selected) ? ' selected' : '') + '>' + esc(s.name) + ' (' + esc(s.start_time) + '–' + esc(s.end_time) + ')</option>';
    }).join('');
  };
  var myOverrides = (data.overrides || []).filter(function (x) { return Number(x.employee_id) === Number(employeeId); });
  var h = '<div class="card" style="margin-top:14px"><h2>Ca làm việc &amp; tăng ca</h2>';
  h += '<div class="bar"><label style="margin:0">Ca mặc định</label><select id="empDefaultShift" style="width:auto" ' + (isHr ? '' : 'disabled') + '>' + opts(currentDefault, false) + '</select>' +
    (isHr ? '<button class="btn" onclick="attSetDefaultShift(' + employeeId + ')">Lưu ca mặc định</button>' : '') + '</div>';
  if (isHr) {
    h += '<div class="bar"><label style="margin:0">Đổi ca theo ngày</label><input type="date" id="ovDate" value="' + esc(attM + '-25') + '" style="width:auto">' +
      '<select id="ovShift" style="width:auto">' + opts(currentDefault, true) + '</select><button class="btn g" onclick="attSetOverrideShift(' + employeeId + ')">Lưu</button></div>';
  }
  if (myOverrides.length) {
    h += '<p class="mut">Ngày đang đổi ca riêng trong tháng: ' + myOverrides.map(function (x) {
      var s = shifts.filter(function (it) { return Number(it.id) === Number(x.shift_id); })[0];
      return esc(x.work_date.slice(8) + '/' + x.work_date.slice(5, 7) + ' → ' + (s ? s.name : '#' + x.shift_id)) +
        (isHr ? ' <button class="btn r s" onclick="attRemoveOverrideShift(' + employeeId + ',\'' + x.work_date + '\')">Hủy</button>' : '');
    }).join(' · ') + '</p>';
  } else {
    h += '<p class="mut">Chưa có ngày đổi ca riêng trong tháng này — nhân viên dùng ca mặc định.</p>';
  }
  if (isHr) {
    h += '<div style="margin-top:12px"><b>Khung giờ các ca</b><p class="mut">Giờ kết ca ≤ giờ vào ca được hiểu là hôm sau (ví dụ 19:00–05:00). OT đến 24:00 nghĩa là tới nửa đêm cùng ngày; ca đêm ghi giờ sáng hôm sau (ví dụ 08:00).</p><div class="tw"><table>' +
      '<tr><th>Tên ca</th><th>Giờ vào</th><th>Giờ kết</th><th>OT đến</th><th>Cho quét sớm (phút)</th><th></th></tr>' +
      shifts.map(function (s) {
        return '<tr><td><input id="sh_n_' + s.id + '" value="' + esc(s.name) + '" style="width:120px"></td>' +
          '<td><input id="sh_s_' + s.id + '" value="' + esc(s.start_time) + '" style="width:75px"></td>' +
          '<td><input id="sh_e_' + s.id + '" value="' + esc(s.end_time) + '" style="width:75px"></td>' +
          '<td><input id="sh_ot_' + s.id + '" value="' + esc(s.ot_end_time) + '" style="width:75px"></td>' +
          '<td><input type="number" id="sh_early_' + s.id + '" value="' + esc(s.early_minutes) + '" style="width:80px"></td>' +
          '<td><button class="btn g s" onclick="attSaveShift(' + s.id + ')">Lưu</button></td></tr>';
      }).join('') + '</table></div></div>';
  }
  return h + '</div>';
}
async function attSetDefaultShift(id) {
  try {
    await api('/attendance/shifts/default/' + id, 'PUT', { shift_id: Number($('empDefaultShift').value) });
    toast('Đã lưu ca mặc định', 'success'); render();
  } catch (e) { fail(e); }
}
async function attSetOverrideShift(id) {
  try {
    var v = $('ovShift').value;
    await api('/attendance/shifts/override/' + id, 'PUT', { work_date: $('ovDate').value, shift_id: v ? Number(v) : null });
    toast('Đã cập nhật lịch ca theo ngày', 'success'); render();
  } catch (e) { fail(e); }
}
async function attRemoveOverrideShift(id, date) {
  try { await api('/attendance/shifts/override/' + id, 'PUT', { work_date: date, shift_id: null }); toast('Đã hủy đổi ca', 'success'); render(); } catch (e) { fail(e); }
}
async function attSaveShift(id) {
  try {
    await api('/attendance/shifts/' + id, 'PUT', {
      name: $('sh_n_' + id).value, start_time: $('sh_s_' + id).value, end_time: $('sh_e_' + id).value,
      ot_end_time: $('sh_ot_' + id).value, early_minutes: Number($('sh_early_' + id).value),
    });
    toast('Đã lưu khung giờ ca', 'success'); render();
  } catch (e) { fail(e); }
}

// Xếp lịch ca nhanh: chọn phòng ban (hoặc tất cả) + khoảng ngày + ca -> áp override cho nhiều NV 1 lần
async function attBulkShift() {
  var data = await api('/attendance/shifts').catch(function () { return { shifts: [] }; });
  var shifts = data.shifts || [];
  var firstDay = attM + '-01';
  var lastDay = attM + '-' + String(new Date(Number(attM.slice(0, 4)), Number(attM.slice(5)), 0).getDate()).padStart(2, '0');
  var deptOpts = [['', 'Tất cả phòng ban']].concat((depts || []).map(function (d) { return [d.id, d.name]; }));
  var shiftOpts = [['', 'Về ca mặc định']].concat(shifts.map(function (s) { return [s.id, s.name + ' (' + s.start_time + '–' + s.end_time + ')']; }));
  modal('Xếp lịch ca nhanh', [
    ['department_id', 'Phòng ban', 'select', deptOpts],
    ['from_date', 'Từ ngày', 'date'],
    ['to_date', 'Đến ngày', 'date'],
    ['shift_id', 'Ca áp dụng', 'select', shiftOpts],
  ], { from_date: firstDay, to_date: lastDay }, async function (v) {
    if (!v.from_date || !v.to_date) return 'Vui lòng chọn khoảng ngày';
    if (v.from_date > v.to_date) return 'Ngày bắt đầu phải trước ngày kết thúc';
    var payload = {
      department_id: v.department_id || null,
      from_date: v.from_date, to_date: v.to_date,
      shift_id: v.shift_id === '' ? null : Number(v.shift_id),
    };
    var r = await api('/attendance/shifts/bulk-override', 'PUT', payload);
    toast('Đã xếp ca cho ' + r.employee_count + ' nhân viên × ' + r.day_count + ' ngày', 'success');
    render();
  }, '<p class="mut">Áp dụng ca cho toàn bộ nhân viên còn làm việc thuộc phạm vi chọn, trong khoảng ngày đã chọn. Chọn "Về ca mặc định" để xóa lịch đổi ca. Ca ghi đè theo ngày luôn được ưu tiên khi quét khuôn mặt.</p>', 'Áp dụng');
}

/* ================= KHUÔN MẶT: TRẠNG THÁI & DUYỆT (quét ngay trong tab Quét khuôn mặt, hoặc tại /kiosk.html) ================= */
function attEdit(id, date, ci, co) {
  modal('Sửa công ngày ' + dmy(date) + '/' + date.slice(0, 4), [['check_in', 'Giờ vào', 'time'], ['check_out', 'Giờ ra', 'time'], ['note', 'Ghi chú'], ['reason', 'Lý do sửa công (bắt buộc)', 'area']], { check_in: ci, check_out: co }, async function (v) {
    await api('/attendance', 'PUT', { employee_id: id, date: date, check_in: v.check_in, check_out: v.check_out, note: v.note, reason: v.reason });
  }, '<p class="mut">Để trống cả giờ vào và giờ ra để xóa dữ liệu ngày này.</p>');
}
function attManualReq() {
  var today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
  modal('Gửi yêu cầu chấm công thủ công', [['date', 'Ngày cần chấm công', 'date'], ['check_in', 'Giờ vào', 'time'], ['check_out', 'Giờ ra (không bắt buộc)', 'time'], ['reason', 'Lý do', 'area']], { date: today }, async function (v) {
    await api('/attendance/manual-requests', 'POST', v);
  }, '<p class="mut">Yêu cầu sẽ chờ Manager/HR duyệt. Chỉ sau khi được duyệt mới được tính vào bảng công.</p>', 'Gửi yêu cầu');
}
function attManualDecision(id, action) {
  if (action === 'approve') return api('/attendance/manual-requests/' + id + '/decide', 'PUT', { action: action }).then(function () { render(); toast('Đã duyệt yêu cầu', 'success'); }).catch(fail);
  modal('Từ chối yêu cầu chấm công', [['note', 'Lý do từ chối', 'area']], {}, async function (v) {
    await api('/attendance/manual-requests/' + id + '/decide', 'PUT', { action: action, note: v.note });
  }, '', 'Từ chối');
}
function attImp() {
  modal('Import dữ liệu máy chấm công', [['csv', 'Dán dữ liệu, mỗi dòng một lượt chấm', 'area']], {}, async function (v) {
    var r = await api('/attendance/import', 'POST', { csv: v.csv });
    if (!r.errors.length) return null;
    return '+Đã nhập ' + r.imported + ' dòng. Dòng lỗi: ' + r.errors.slice(0, 6).join('; ');
  }, '<p class="mut">Cột: mã nhân viên, ngày, giờ vào, giờ ra<br>Ví dụ: NV010, 15/10/2026, 08:05, 17:32<br>Ngày dạng DD/MM/YYYY hoặc YYYY-MM-DD. Dữ liệu trùng ngày sẽ được ghi đè.</p>', 'Import');
}

/* ================= NGHỈ PHÉP ================= */
async function vLeave() {
  var res = await Promise.all([api('/leave/types'), api('/leave/balance').catch(function () { return null; }), api('/leave?status=' + encodeURIComponent(lvS))]);
  var types = res[0], bal = res[1], list = res[2], h = '';
  if (bal) {
    h += '<div class="kpis">' + kpi('Phép năm ' + bal.year, bal.quota, 'tổng số ngày', 'logs') + kpi('Đã nghỉ', bal.used, '', 'sun') + kpi('Đang chờ duyệt', bal.pending, '', 'hourglass') + kpi('Còn lại', bal.remaining, '', 'leave') + '</div>';
  }
  h += '<div class="bar"><input id="leaveSearch" placeholder="Tìm tên hoặc mã nhân viên..." value="' + esc(leaveQ) + '" oninput="filterRender(\'leaveSearch\',\'leaveQ\',\'leavePage\')">' +
    '<input type="month" style="width:auto;flex:none" value="' + esc(leaveMonth) + '" onchange="leaveMonth=this.value;leavePage=1;render()">' +
    (me.role==='employee'?'':'<select style="width:auto" onchange="leaveDept=this.value;leavePage=1;render()"><option value="">Tất cả phòng ban</option>'+depts.map(function(d){return '<option value="'+d.id+'"'+(String(d.id)===leaveDept?' selected':'')+'>'+esc(d.name)+'</option>'}).join('')+'</select>') +
    '<select style="width:auto" onchange="lvS=this.value;leavePage=1;render()"><option value="">Tất cả trạng thái</option>' +
    ['Chờ quản lý', 'Chờ HR', 'Đã duyệt', 'Từ chối', 'Đã hủy'].map(function (s) { return '<option' + (s === lvS ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select>' +
    '<span class="sp"></span><button class="btn" onclick="lvNew()">+ Tạo đơn nghỉ</button></div>';
  window._types = types;
  var showWho = me.role !== 'employee';
  var filtered=list.filter(function(row){
    var query=leaveQ.trim().toLocaleLowerCase('vi');
    var matchesQuery=!query||[row.name,row.code].some(function(value){return String(value||'').toLocaleLowerCase('vi').indexOf(query)>=0});
    var matchesMonth=!leaveMonth||(row.from_date<=leaveMonth+'-31'&&row.to_date>=leaveMonth+'-01');
    return matchesQuery&&matchesMonth&&(!leaveDept||String(row.department_id)===leaveDept);
  });
  var page=pageData(filtered,leavePage,10);leavePage=page.page;
  h += '<div class="card tw"><table><tr>' + (showWho ? '<th>Nhân viên</th>' : '') + '<th>Loại</th><th>Thời gian</th><th>Số ngày</th><th>Lý do</th><th>Trạng thái</th><th></th></tr>' +
    page.items.map(function (r) {
      return '<tr>' + (showWho ? '<td><div class="who">' + avatar(r.name) + '<div><b>' + esc(r.name) + '</b><span class="mut">' + esc(r.department || '') + '</span></div></div></td>' : '') + '<td>' + esc(r.type) + '</td><td style="white-space:nowrap">' +
        dmy(r.from_date) + (r.to_date !== r.from_date ? ' → ' + dmy(r.to_date) : '') + '/' + r.from_date.slice(0, 4) + (r.half ? ' (nửa ngày)' : '') + '</td><td>' + r.days + '</td><td>' + esc(r.reason) +
        (r.manager_note ? '<div class="mut">Phản hồi: ' + esc(r.manager_note) + '</div>' : '') + '</td><td>' + stTag(r.status) + '</td><td style="white-space:nowrap">' +
        (r.can_decide ? '<button class="btn s" onclick="lvOk(' + r.id + ')">Duyệt</button> <button class="btn r s" onclick="lvNo(' + r.id + ')">Từ chối</button> ' : '') +
        (r.can_cancel ? '<button class="btn g s" onclick="lvCancel(' + r.id + ')">Hủy đơn</button>' : '') + '</td></tr>';
    }).join('') + (filtered.length ? '' : '<tr><td colspan="7" class="empty">Không tìm thấy đơn nghỉ phù hợp với bộ lọc.</td></tr>') + '</table>' + pageBar(page.page,page.count,page.total,'leave') + '</div>' +
    '<p class="mut">Luồng duyệt: Nhân viên gửi đơn → Quản lý phòng ban duyệt → HR xác nhận. Nghỉ phép năm chỉ tính ngày làm việc (không tính cuối tuần, ngày lễ).</p>';
  $('v').innerHTML = h;
}
function lvNew() {
  modal('Tạo đơn nghỉ', [['type_id', 'Loại nghỉ', 'select', window._types.map(function (t) { return [t.id, t.name + (t.paid ? '' : ' (không lương)')]; })], ['from_date', 'Từ ngày', 'date'], ['to_date', 'Đến ngày (bỏ trống nếu nghỉ 1 ngày)', 'date'],
    ['half', 'Hình thức', 'select', [['0', 'Cả ngày'], ['1', 'Nửa ngày (chỉ khi nghỉ 1 ngày)']]], ['reason', 'Lý do', 'area']], {}, async function (v) {
    await api('/leave', 'POST', { type_id: +v.type_id, from_date: v.from_date, to_date: v.to_date || v.from_date, half: v.half === '1', reason: v.reason });
  }, '', 'Gửi đơn');
}
async function lvOk(id) { try { await api('/leave/' + id + '/decide', 'PUT', { action: 'approve' }); toast('Đã chuyển đơn sang bước tiếp theo','success'); render(); } catch (e) { fail(e); } }
function lvNo(id) {
  modal('Từ chối đơn nghỉ', [['note', 'Lý do từ chối', 'area']], {}, async function (v) { await api('/leave/' + id + '/decide', 'PUT', { action: 'reject', note: v.note }); }, '', 'Từ chối');
}
function lvCancel(id) { modal('Hủy đơn nghỉ',[],{},async function(){await api('/leave/'+id+'/cancel','PUT')},'<p>Bạn có chắc muốn hủy đơn nghỉ này không?</p>','Hủy đơn'); }

/* ================= LƯƠNG ================= */
async function vPay() {
  var h = '';
  if (mng()) {
    h += '<div class="bar"><div class="seg"><button class="' + (payTab === 'periods' ? 'on' : '') + '" onclick="payTab=\'periods\';payOpen=null;render()">Kỳ lương</button>' +
      '<button class="' + (payTab === 'salary' ? 'on' : '') + '" onclick="payTab=\'salary\';render()">Thiết lập lương nhân viên</button>' +
      '<button class="' + (payTab === 'policy' ? 'on' : '') + '" onclick="payTab=\'policy\';render()">Phụ cấp &amp; quy chế thưởng</button></div></div>';
    if (payTab === 'salary') return paySalary(h);
    if (payTab === 'policy') return payPolicyTab(h);
  }
  var ps = await api('/payroll/periods');
  if (payOpen) return payDetail(h, ps);
  var advanceData = await api('/payroll/advances');
  if (mng()) {
    var autoSt = await api('/payroll/automation/status').catch(function () { return null; });
    h += payAutoCard(autoSt);
    h += payAdvanceReview(advanceData.requests);
    h += '<div class="bar"><input type="month" id="np_m" value="' + thisMonth() + '" style="width:auto;flex:none"><button class="btn" onclick="payNew()">+ Tạo kỳ lương</button></div>';
    h += '<div class="card tw"><table><tr><th>Tháng</th><th>Trạng thái</th><th>Số phiếu</th><th>Tổng thu nhập</th><th>Tổng thực nhận</th><th></th></tr>' +
      ps.map(function (p) {
        var draft = p.status === 'Nháp';
        return '<tr><td><b>' + p.month + '</b></td><td>' + stTag(p.status) + '</td><td>' + p.headcount + '</td><td>' + fmt(p.total_gross) + '</td><td>' + fmt(p.total_net) + '</td><td style="white-space:nowrap">' +
          '<button class="btn g s" onclick="payOpen=' + p.id + ';render()">Xem</button> ' +
          (draft ? '<button class="btn s" onclick="payCalc(' + p.id + ')">Tính lương</button> <button class="btn s" onclick="payLock(' + p.id + ')">Chốt</button> <button class="btn r s" onclick="payDel(' + p.id + ')">Xóa</button> '
            : (me.role === 'admin' ? '<button class="btn r s" onclick="payUnlock(' + p.id + ')">Mở khóa</button> ' : '')) +
          '<button class="btn g s" onclick="payCsv(' + p.id + ',\'' + p.month + '\')">Xuất CSV</button></td></tr>';
      }).join('') + (ps.length ? '' : '<tr><td colspan="6" class="mut">Chưa có kỳ lương. Hãy thiết lập lương nhân viên, rồi tạo kỳ lương.</td></tr>') + '</table></div>' +
      '<p class="mut">Quy trình: Thiết lập lương → Tạo kỳ → Tính lương → kế toán kiểm tra → Chốt. Sau khi chốt, nhân viên mới xem được phiếu lương của mình. Cấu hình bảo hiểm, thuế ở tab Cấu hình.</p>';
  } else {
    h += payAdvanceSelf(advanceData);
    h += '<div class="card"><h2>Phiếu lương của tôi</h2>' + (ps.length ? ps.map(function (p) {
      return '<div class="li"><span>Tháng ' + p.month.slice(5) + '/' + p.month.slice(0, 4) + '</span><button class="btn g s" onclick="payOpen=' + p.id + ';render()">Xem phiếu</button></div>';
    }).join('') : '<p class="mut">Chưa có phiếu lương nào được chốt.</p>') + '</div>';
  }
  $('v').innerHTML = h;
}
function payAdvanceSelf(data) {
  var s = data.summary, requests = data.requests || [];
  var canRequest = s.configured && !s.locked && s.available > 0;
  return '<div class="card"><h2>Lương tạm tính đến hiện tại · ' + esc(s.month) + '</h2>' +
    (s.configured
      ? '<div class="kpis">' + kpi('Thu nhập tạm tính (trước thuế/BH)', fmt(s.accrued_gross), '', 'pay') +
        kpi('Ngày công được tính', s.credited_days + ' / ' + s.std_days, '', 'check') +
        kpi('Hạn mức ứng (50%)', fmt(s.advance_limit), '', 'logs') +
        kpi('Còn có thể ứng', fmt(s.available), '', 'doc') + '</div>'
      : '<p class="mut">Bạn chưa được thiết lập lương. Vui lòng liên hệ HR.</p>') +
    (s.locked ? '<p class="mut">Kỳ lương đã chốt nên không thể gửi yêu cầu ứng mới.</p>' : '') +
    (canRequest ? '<button class="btn" onclick="advanceNew(' + s.available + ')">+ Xin ứng lương</button>' : '') +
    '<p class="mut">Đây là số tạm tính theo công đã hoàn tất và phép có lương đã duyệt, chưa trừ thuế/BH; hạn mức ứng tối đa là 50%. Yêu cầu được HR duyệt mới được ghi nhận vào kỳ lương. Hệ thống không chuyển tiền thực tế.</p>' +
    '<h3>Yêu cầu ứng lương của tôi</h3><div class="tw"><table><tr><th>Kỳ</th><th>Số tiền</th><th>Lý do</th><th>Trạng thái</th><th>Phản hồi</th></tr>' +
    requests.map(function (r) {
      return '<tr><td>' + esc(r.month) + '</td><td>' + fmt(r.amount) + '</td><td>' + esc(r.note) + '</td><td>' + stTag(r.status) + '</td><td>' + esc(r.review_note || '') + '</td></tr>';
    }).join('') + (requests.length ? '' : '<tr><td colspan="5" class="mut">Chưa có yêu cầu ứng lương.</td></tr>') + '</table></div></div>';
}
function payAdvanceReview(requests) {
  return '<div class="card tw"><h2>Yêu cầu ứng lương</h2><table><tr><th>Nhân viên</th><th>Kỳ</th><th>Số tiền</th><th>Lý do</th><th>Trạng thái</th><th>Phản hồi</th><th></th></tr>' +
    requests.map(function (r) {
      return '<tr><td>' + esc(r.code + ' · ' + r.name) + '</td><td>' + esc(r.month) + '</td><td>' + fmt(r.amount) + '</td><td>' + esc(r.note) + '</td><td>' + stTag(r.status) + '</td><td>' + esc(r.review_note || '') + '</td><td>' +
        (r.status === 'Chờ duyệt' ? '<button class="btn s" onclick="advanceDecision(' + r.id + ',\'approve\')">Duyệt</button> <button class="btn r s" onclick="advanceDecision(' + r.id + ',\'reject\')">Từ chối</button>' : '') +
        '</td></tr>';
    }).join('') + (requests.length ? '' : '<tr><td colspan="7" class="mut">Chưa có yêu cầu ứng lương.</td></tr>') + '</table></div>' +
    '<p class="mut">Duyệt sẽ ghi khoản ứng vào kỳ Nháp; nếu kỳ đã được tính trước đó, hãy bấm “Tính lương” lại để cập nhật. Hệ thống không chuyển tiền thật.</p>';
}
function advanceNew(max) {
  modal('Xin ứng lương', [['amount', 'Số tiền (VND)', 'number'], ['note', 'Lý do', 'area']], {}, async function (value) {
    await api('/payroll/advances', 'POST', { amount: Number(value.amount), note: value.note });
  }, '<p class="mut">Số tiền tối đa hiện tại: <b>' + fmt(max) + ' đồng</b>. Yêu cầu cần HR duyệt và sẽ được trừ vào kỳ lương tháng này.</p>', 'Gửi yêu cầu');
}
function advanceDecision(id, action) {
  if (action === 'reject') {
    modal('Từ chối yêu cầu ứng lương', [['note', 'Lý do từ chối (không bắt buộc)', 'area']], {}, async function (value) {
      await api('/payroll/advances/' + id + '/decision', 'PUT', { action: action, note: value.note });
    }, '', 'Từ chối');
    return;
  }
  modal('Duyệt yêu cầu ứng lương', [], {}, async function () {
    await api('/payroll/advances/' + id + '/decision', 'PUT', { action: action });
  }, '<p>Khoản ứng sẽ được ghi nhận vào kỳ lương và trừ khi tính thực nhận cuối tháng. Hệ thống không thực hiện chuyển tiền.</p>', 'Duyệt ứng');
}
async function payDetail(h, ps) {
  var r = await api('/payroll/periods/' + payOpen + '/payslips');
  slips = r.payslips;
  payMonth = r.period.month;
  h += '<div class="bar"><button class="btn g s" onclick="payOpen=null;render()">← Quay lại</button><b style="align-self:center">Kỳ lương ' + r.period.month + '</b> ' + stTag(r.period.status) + '</div>';
  h += '<div class="card tw"><table><tr><th>Mã</th><th>Họ tên</th><th>Công</th><th>Tăng ca</th><th>Thưởng</th><th>Tổng thu nhập</th><th>Bảo hiểm</th><th>Thuế TNCN</th><th>Phạt + tạm ứng</th><th>Thực nhận</th><th></th></tr>' +
    slips.map(function (s, i) {
      return '<tr><td>' + esc(s.employee_code) + '</td><td>' + esc(s.employee_name) + '</td><td>' + s.paid_days + '/' + s.std_days + '</td><td>' + (s.overtime_hours ? s.overtime_hours + 'h · ' + fmt(s.overtime_pay) : '—') + '</td><td>' + (s.bonus ? fmt(s.bonus) : '') + '</td><td>' + fmt(s.gross) + '</td><td>' + fmt(s.insurance) + '</td><td>' + fmt(s.tax) + '</td><td>' + ((s.penalty + s.advance) ? fmt(s.penalty + s.advance) : '') + '</td><td><b>' + fmt(s.net) + '</b></td><td><button class="btn g s" onclick="slip(' + i + ')">Chi tiết</button></td></tr>';
    }).join('') + (slips.length ? '' : '<tr><td colspan="11" class="mut">' + (mng() ? 'Chưa có phiếu lương. Quay lại và bấm "Tính lương".' : 'Không có phiếu lương') + '</td></tr>') + '</table></div>';
  if (mng()) h += await payAdjCard(r.period);
  $('v').innerHTML = h;
}
var ADJ = { bonus: 'Thưởng', penalty: 'Phạt', advance: 'Tạm ứng' };
async function payAdjCard(p) {
  var adj = await api('/payroll/periods/' + p.id + '/adjustments'), draft = p.status === 'Nháp';
  var isHr = me.role === 'admin' || me.role === 'hr';
  return '<div class="card tw"><h2>Thưởng, phạt, tạm ứng</h2>' +
    (draft && isHr ? '<div class="bar"><button class="btn" onclick="adjNew(' + p.id + ')">+ Thêm khoản</button>' +
      '<button class="btn g" onclick="bonusAutoOpen(' + p.id + ',\'attendance\')">Tính thưởng chuyên cần tháng</button>' +
      '<button class="btn g" onclick="bonusAutoOpen(' + p.id + ',\'performance\')">Tính thưởng hiệu suất tháng</button>' +
      '<button class="btn g" onclick="bonusAutoOpen(' + p.id + ',\'year_end\')">Tính thưởng cuối năm pro-rata</button></div>' : '') +
    '<table><tr><th>Mã</th><th>Họ tên</th><th>Loại</th><th>Số tiền</th><th>Lý do / ghi chú</th><th>Người nhập</th><th></th></tr>' +
    adj.map(function (a) {
      var by = String(a.created_by || '').indexOf('auto:') === 0 ? 'Hệ thống tự đề xuất' : a.created_by;
      return '<tr><td>' + esc(a.code) + '</td><td>' + esc(a.name) + '</td><td>' + ADJ[a.type] + '</td><td>' + fmt(a.amount) + '</td><td>' + esc(a.note) + '</td><td>' + esc(by) + '</td><td>' +
        (draft ? '<button class="btn r s" onclick="adjDel(' + p.id + ',' + a.id + ')">Xóa</button>' : '') + '</td></tr>';
    }).join('') + (adj.length ? '' : '<tr><td colspan="7" class="mut">Chưa có khoản nào.</td></tr>') + '</table>' +
    (draft ? '<p class="mut">Thưởng cộng vào thu nhập và chịu thuế TNCN (không tính vào lương đóng BHXH). Nút thưởng tự động sẽ <b>thay thế các khoản do chính nó tạo ra trước đó</b>, không cộng dồn lặp và không đụng đến khoản thưởng nhập tay. Sau khi thêm/sửa hãy bấm "Tính lương".</p>' : '') + '</div>';
}
async function adjNew(pid) {
  var emps = (await api('/employees')).filter(function (e) { return e.status !== 'Nghỉ việc'; });
  modal('Thêm khoản thưởng / phạt / tạm ứng', [
    ['employee_id', 'Nhân viên', 'select', emps.map(function (e) { return [e.id, e.code + ' – ' + e.name]; })],
    ['type', 'Loại', 'select', [['bonus', 'Thưởng'], ['penalty', 'Phạt'], ['advance', 'Tạm ứng']]],
    ['amount', 'Số tiền (VND)', 'number'], ['note', 'Lý do / ghi chú (bắt buộc với thưởng, phạt)']], {}, async function (v) {
    await api('/payroll/periods/' + pid + '/adjustments', 'POST', { employee_id: +v.employee_id, type: v.type, amount: +v.amount, note: v.note });
  });
}
async function adjDel(pid, id) { if (!confirm('Xóa khoản này?')) return; try { await api('/payroll/periods/' + pid + '/adjustments/' + id, 'DELETE'); render(); } catch (e) { fail(e); } }
function slip(i) {
  var s = slips[i], row = function (a, b, cls) { return '<tr' + (cls ? ' style="font-weight:700"' : '') + '><td>' + a + '</td><td style="text-align:right">' + b + '</td></tr>'; };
  var html = '<div class="mut">' + esc(s.employee_code) + ' · ' + esc(s.department || '') + '</div><table style="min-width:0;margin-top:8px">' +
    row('Ngày công chuẩn', s.std_days) + row('Ngày công đi làm', s.present_days) + row('Nghỉ phép có lương', s.paid_leave_days) + row('Nghỉ không lương', s.unpaid_leave_days) + row('Vắng', s.absent_days) +
    row('Lương cơ bản (hợp đồng)', fmt(s.base_salary)) + row('Phụ cấp (hợp đồng)', fmt(s.allowance)) +
    (s.overtime_hours ? row('Tăng ca (' + s.overtime_hours + ' giờ)', '+ ' + fmt(s.overtime_pay)) : '') +
    (s.bonus ? row('Thưởng', '+ ' + fmt(s.bonus)) : '') + row('Tổng thu nhập thực tế', fmt(s.gross), 1) +
    row('Bảo hiểm (BHXH + BHYT + BHTN)', '- ' + fmt(s.insurance)) + row('Người phụ thuộc', s.dependents) + row('Thu nhập tính thuế', fmt(s.taxable)) + row('Thuế TNCN', '- ' + fmt(s.tax)) + (s.penalty ? row('Phạt', '- ' + fmt(s.penalty)) : '') + (s.advance ? row('Tạm ứng', '- ' + fmt(s.advance)) : '') + row('Thực nhận', fmt(s.net), 1) + '</table>';
  html += '<button class="btn g s" onclick="printSlip(' + i + ')">In / lưu PDF</button>';
  modal('Phiếu lương – ' + esc(s.employee_name), [], {}, async function () { }, html, 'Đóng');
}
function printSlip(i) {
  var s = slips[i], w = window.open('', '_blank');
  if (!w) return fail(new Error('Trình duyệt đang chặn cửa sổ in. Hãy cho phép mở cửa sổ bật lên rồi thử lại.'));
  var rows = [
    ['Ngày công chuẩn', s.std_days], ['Ngày công đi làm', s.present_days],
    ['Nghỉ phép có lương', s.paid_leave_days], ['Nghỉ không lương', s.unpaid_leave_days],
    ['Vắng', s.absent_days], ['Lương cơ bản', fmt(s.base_salary)], ['Phụ cấp', fmt(s.allowance)],
  ];
  if (s.overtime_hours) rows.push(['Tăng ca (' + s.overtime_hours + ' giờ)', fmt(s.overtime_pay)]);
  if (s.bonus) rows.push(['Thưởng', fmt(s.bonus)]);
  rows.push(['Tổng thu nhập', fmt(s.gross)], ['Bảo hiểm', fmt(s.insurance)], ['Thu nhập tính thuế', fmt(s.taxable)],
    ['Thuế TNCN', fmt(s.tax)], ['Phạt', fmt(s.penalty)], ['Tạm ứng', fmt(s.advance)], ['Thực nhận', fmt(s.net)]);
  w.document.write('<!doctype html><html lang="vi"><meta charset="utf-8"><title>Phiếu lương</title><style>body{font:14px Arial,sans-serif;max-width:760px;margin:40px auto;color:#18342d}h1{font-size:24px}p{color:#5f716b}table{width:100%;border-collapse:collapse;margin:24px 0}td{padding:10px;border-bottom:1px solid #ddd}td:last-child{text-align:right}tr:last-child{font-weight:bold;font-size:17px}@media print{button{display:none}}</style><h1>Phiếu lương tháng ' + esc(payMonth) + '</h1><p>' + esc(s.employee_name) + ' · ' + esc(s.employee_code) + ' · ' + esc(s.department || '') + '</p><table>' +
    rows.map(function (row) { return '<tr><td>' + esc(row[0]) + '</td><td>' + esc(row[1]) + '</td></tr>'; }).join('') +
    '</table><button onclick="window.print()">In / lưu PDF</button></html>');
  w.document.close();
}
function payAutoCard(st) {
  if (!st || !st.settings) return '';
  var s = st.settings, runs = st.runs || {};
  function fmtRun(r) {
    if (!r || !r.ran_at) return 'Chưa chạy lần nào (sẽ chạy đúng lịch hoặc bấm Chạy ngay bên dưới).';
    var t = new Date(r.ran_at).toLocaleString('vi-VN');
    return t + ' · ' + (r.detail || r.last_status || '');
  }
  return '<div class="card" style="margin-bottom:14px;border:1px solid #d7e6f5;background:#f7fbff"><h2 style="margin-top:0">Tự động hóa tính lương &amp; chốt lương</h2>' +
    '<p class="mut" style="margin:4px 0">• <strong>Tự tính lương nháp:</strong> ' + (s.draft_enabled ? 'Bật — chạy lúc ' + esc(s.draft_time) + ' hằng ngày' : 'Đang tắt') + ' · tự tạo kỳ tháng hiện tại nếu chưa có và cập nhật lại phiếu nháp theo công mới nhất (chỉ kỳ ở trạng thái Nháp, không đụng kỳ đã chốt).<br><span class="mut">Gần nhất: ' + esc(fmtRun(runs.draft)) + '</span></p>' +
    '<p class="mut" style="margin:4px 0">• <strong>Tự chốt kỳ lương:</strong> ' + (s.lock_enabled ? 'Bật — chạy lúc ' + esc(s.lock_time) + ' ngày ' + esc(s.lock_day) + ' hằng tháng' : 'Đang tắt') + ' · tự tính lại lương mới nhất cho kỳ tháng trước, kiểm tra không còn cảnh báo critical thì mới chốt và gửi thông báo phiếu lương; nếu còn cảnh báo thì giữ Nháp, báo cho HR và tự thử lại ngày hôm sau.<br><span class="mut">Gần nhất: ' + esc(fmtRun(runs.lock)) + '</span></p>' +
    '<p class="mut" style="margin:8px 0 4px">Công tắc và giờ chạy chỉnh ở tab <b>Cấu hình</b> (mục Tự động hóa tính lương &amp; chốt lương). Để trống ô tháng dưới đây thì Tính nháp áp dụng tháng này còn Kiểm tra chốt áp dụng tháng trước.</p>' +
    '<div class="bar" style="margin:6px 0 0"><input type="month" id="autoMonth" style="width:auto;flex:none" title="Tháng áp dụng khi bấm Chạy ngay"><button class="btn s" onclick="payAutoRun(\'draft\')">Chạy tính nháp ngay</button><button class="btn s" onclick="payAutoRun(\'lock\')">Kiểm tra tự chốt ngay</button></div></div>';
}
async function payAutoRun(kind) {
  try {
    var m = $('autoMonth') ? $('autoMonth').value.trim() : '';
    var r = await api('/payroll/automation/run', 'POST', m ? { kind: kind, month: m } : { kind: kind });
    var res = r.result || {};
    var data = null;
    if (res.period_id) data = await api('/payroll/periods/' + res.period_id + '/payslips');
    var title = kind === 'draft' ? 'Kết quả tự động tính lương nháp' : 'Kết quả kiểm tra tự động chốt lương';
    if (data && data.period) title += ' · Tháng ' + data.period.month + ' (' + data.period.status + ')';
    else title += (res.month ? ' · Tháng ' + res.month : '');
    var h = '<p style="margin:4px 0 10px">' + esc(res.message || 'Đã hoàn tất') + '</p>';
    if (res.critical && res.critical.length) {
      h += '<div class="err" style="margin-bottom:12px"><b>Danh sách cảnh báo critical chặn chốt:</b><br>' + res.critical.map(esc).join('<br>') + '</div>';
    }
    if (data && data.payslips) {
      var slips = data.payslips;
      var gross = slips.reduce(function (sum, s) { return sum + Number(s.gross || 0); }, 0);
      var net = slips.reduce(function (sum, s) { return sum + Number(s.net || 0); }, 0);
      h += '<div class="bar" style="gap:18px;margin:0 0 10px;padding:8px 12px;background:var(--bg);border-radius:8px">' +
        '<span>Số phiếu: <b>' + slips.length + '</b></span><span>Tổng thu nhập: <b>' + fmt(gross) + '</b></span><span>Tổng thực nhận: <b>' + fmt(net) + '</b></span></div>';
      h += '<div class="tw" style="max-height:46vh;overflow:auto"><table><thead><tr><th>Mã</th><th>Họ tên</th><th>Công</th><th>Tăng ca</th><th>Thưởng</th><th>Tổng thu nhập</th><th>Bảo hiểm</th><th>Thuế TNCN</th><th>Phạt + tạm ứng</th><th>Thực nhận</th></tr></thead><tbody>' +
        slips.map(function (s) {
          return '<tr><td>' + esc(s.employee_code) + '</td><td>' + esc(s.employee_name) + '</td><td>' + s.paid_days + '/' + s.std_days + '</td><td>' + (s.overtime_hours ? s.overtime_hours + 'h · ' + fmt(s.overtime_pay) : '—') + '</td><td>' + (s.bonus ? fmt(s.bonus) : '') + '</td><td>' + fmt(s.gross) + '</td><td>' + fmt(s.insurance) + '</td><td>' + fmt(s.tax) + '</td><td>' + ((s.penalty + s.advance) ? fmt(s.penalty + s.advance) : '') + '</td><td><b>' + fmt(s.net) + '</b></td></tr>';
        }).join('') + (slips.length ? '' : '<tr><td colspan="10" class="mut">Chưa có phiếu lương trong kỳ này.</td></tr>') + '</tbody></table></div>';
      if (res.status === 'blocked-critical') h += '<p class="mut" style="margin:8px 0 0">Bảng trên là phiếu lương <b>nháp</b> hiện tại — chưa bị chốt, bạn có thể xử lý lỗi rồi tính/chốt lại bất cứ lúc nào.</p>';
      if (res.status === 'locked') h += '<p class="mut" style="margin:8px 0 0">Kỳ lương đã chuyển sang <b>Đã chốt</b> và hệ thống đã gửi thông báo phiếu lương tới từng nhân viên.</p>';
    } else {
      h += '<p class="mut">Chưa có bảng phiếu lương để hiển thị cho tháng này. Bạn có thể chọn tháng khác trong ô phía trên hoặc chạy "Tính nháp" trước rồi kiểm tra chốt.</p>';
    }
    var pid = res.period_id || (data && data.period && data.period.id);
    $('m').innerHTML = '<div class="ov"><div class="md" style="max-width:1180px">' +
      '<h2 style="margin-top:0">' + esc(title) + '</h2>' + h +
      '<div style="display:flex;gap:8px;margin-top:16px;justify-content:flex-end;flex-wrap:wrap">' +
      '<button class="btn g" onclick="closeM();render()">Đóng</button>' +
      (pid ? '<button class="btn" onclick="closeM();payOpen=' + Number(pid) + ';render()">Mở trang chi tiết kỳ lương</button>' : '') +
      '</div></div></div>';
    var okToast = res.status === 'locked' || res.status === 'created-and-calculated' || res.status === 'calculated';
    toast(okToast ? (kind === 'draft' ? 'Đã cập nhật bảng lương nháp' : 'Đã tự động chốt kỳ lương') : 'Đã kiểm tra, xem chi tiết trong bảng', okToast ? 'success' : 'info');
  } catch (e) { fail(e); }
}
function payNew() {
  var m = $('np_m').value;
  if (!m) return;
  api('/payroll/periods', 'POST', { month: m }).then(function(){toast('Đã tạo kỳ lương','success');render()}).catch(fail);
}
async function payCalc(id) {
  try {
    var r = await api('/payroll/periods/' + id + '/calculate', 'POST');
    var html = '<p>Đã tính lương cho <b>' + r.count + '</b> nhân viên.</p>' + (r.warning ? '<div class="err">' + esc(r.warning) + '</div>' : '') +
      (r.negative && r.negative.length ? '<div class="err">Thực nhận bị âm (phạt + tạm ứng lớn hơn thu nhập): ' + esc(r.negative.join(', ')) + '. Hãy kiểm tra lại.</div>' : '') +
      (r.unapplied_adjustments ? '<div class="err">' + r.unapplied_adjustments + ' nhân viên có thưởng/phạt/tạm ứng nhưng không có phiếu lương (chưa thiết lập lương hoặc đã nghỉ việc), các khoản này chưa được áp dụng.</div>' : '') +
      (r.skipped.length ? '<p class="mut">Bỏ qua ' + r.skipped.length + ' người chưa thiết lập lương: ' + esc(r.skipped.slice(0, 8).join(', ')) + (r.skipped.length > 8 ? '...' : '') + '</p>' : '');
    modal('Kết quả tính lương', [], {}, async function () { }, html, 'Xong');
  } catch (e) { fail(e); }
}
function payLock(id) { modal('Chốt kỳ lương',[],{},async function(){await api('/payroll/periods/'+id+'/lock','POST')},'<p>Sau khi chốt, nhân viên có thể xem phiếu lương và dữ liệu trong kỳ sẽ bị khóa.</p>','Chốt kỳ'); }
function payUnlock(id) { modal('Mở khóa kỳ lương',[],{},async function(){await api('/payroll/periods/'+id+'/unlock','POST')},'<p>Nhân viên sẽ không xem được phiếu cho đến khi kỳ lương được chốt lại.</p>','Mở khóa'); }
function payDel(id) { modal('Xóa kỳ lương nháp',[],{},async function(){await api('/payroll/periods/'+id,'DELETE')},'<p>Thao tác này sẽ xóa kỳ lương nháp. Bạn có chắc muốn tiếp tục?</p>','Xóa kỳ'); }
async function payCsv(id, month) {
  try {
    var r = await fetch('/api/payroll/periods/' + id + '/export', { headers: { Authorization: 'Bearer ' + TOKEN } });
    if (!r.ok) throw new Error((await r.json().catch(function () { return {}; })).error || 'Không xuất được file');
    var url = URL.createObjectURL(await r.blob()), a = document.createElement('a');
    a.href = url; a.download = 'bang-luong-' + month + '.csv'; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
  } catch (e) { fail(e); }
}
async function paySalary(h) {
  var l = await api('/payroll/salary');
  window._sal = l;
  h += '<div class="card tw"><table><tr><th>Mã</th><th>Họ tên</th><th>Chức danh</th><th>Lương cơ bản</th><th>Phụ cấp</th><th>NPT</th><th>Đóng BH</th><th>Trạng thái</th><th></th></tr>' +
    l.map(function (x, i) {
      return '<tr><td class="mut">' + esc(x.code) + '</td><td><div class="who">' + avatar(x.name) + '<b>' + esc(x.name) + '</b></div></td><td class="mut">' + esc(x.position || '—') + '</td><td>' + fmt(x.base_salary) + '</td><td>' + fmt(x.allowance) + (x.exempt_allowance ? '<div class="mut" style="font-size:12px">miễn thuế ' + fmt(x.exempt_allowance) + '</div>' : '') + '</td><td>' + x.dependents + '</td><td>' + (x.insured ? 'Có' : 'Không') + '</td><td>' +
        (x.configured ? '<span class="tag t-ok">Đã thiết lập</span>' : '<span class="tag t-wa">Chưa có</span>') + '</td><td style="white-space:nowrap"><button class="btn g s" onclick="salEdit(' + i + ')">Sửa</button> <button class="btn g s" onclick="salHistory(' + i + ')">Lịch sử</button></td></tr>';
    }).join('') + '</table></div><p class="mut">Nhân viên chưa thiết lập lương sẽ bị bỏ qua khi tính lương. NPT = số người phụ thuộc đã đăng ký giảm trừ.</p>';
  $('v').innerHTML = h;
}
function salEdit(i) {
  var x = window._sal[i];
  modal('Thiết lập lương – ' + esc(x.name), [['base_salary', 'Lương cơ bản (VND/tháng)', 'number'], ['allowance', 'Tổng phụ cấp (VND/tháng)', 'number'], ['exempt_allowance', 'Trong đó phụ cấp miễn thuế (ăn trưa, điện thoại... theo quy định)', 'number'],
    ['dependents', 'Số người phụ thuộc', 'number'], ['insured', 'Đóng bảo hiểm bắt buộc', 'select', [['1', 'Có'], ['0', 'Không (ví dụ thử việc, hợp đồng dưới 1 tháng)']]],
    ['insured_salary', 'Mức lương đóng BH (để 0 = bằng lương cơ bản)', 'number'],
    ['effective_from', 'Ngày hiệu lực (để trống = áp từ đầu tháng này)', 'date']], { base_salary: x.base_salary, allowance: x.allowance, exempt_allowance: x.exempt_allowance, dependents: x.dependents, insured: x.insured ? '1' : '0', insured_salary: x.insured_salary, effective_from: '' }, async function (v) {
    await api('/payroll/salary/' + x.employee_id, 'PUT', { base_salary: +v.base_salary || 0, allowance: +v.allowance || 0, exempt_allowance: +v.exempt_allowance || 0, dependents: +v.dependents || 0, insured: v.insured === '1', insured_salary: +v.insured_salary || 0, effective_from: v.effective_from || '' });
  });
}
async function salHistory(i) {
  var x = window._sal[i];
  try {
    var rows = await api('/payroll/salary/' + x.employee_id + '/history');
    var html = '<div class="tw"><table><tr><th>Hiệu lực từ</th><th>Lương cơ bản</th><th>Phụ cấp</th><th>Miễn thuế</th><th>Ghi chú</th></tr>' +
      rows.map(function (r) {
        return '<tr><td>' + esc(dmy(r.effective_from)) + '</td><td>' + fmt(r.base_salary) + '</td><td>' + fmt(r.allowance) + '</td><td>' + fmt(r.exempt_allowance) + '</td><td class="mut">' + esc(r.note) + '</td></tr>';
      }).join('') + (rows.length ? '' : '<tr><td colspan="5" class="mut">Chưa có lịch sử.</td></tr>') + '</table></div>';
    modal('Lịch sử thay đổi lương – ' + esc(x.name), [], {}, async function () {}, html, 'Đóng');
  } catch (e) { fail(e); }
}

async function payPolicyTab(h) {
  var posRules = await api('/payroll/position-allowances');
  var policy = await api('/payroll/bonus-policy');
  var fields = [
    ['attendance_full_amount', 'Thưởng chuyên cần đủ (VND/tháng)', 'number'],
    ['attendance_max_late', 'Tối đa số lần đi muộn để hưởng 100%', 'number'],
    ['attendance_partial_max_late', 'Số lần muộn tối đa để hưởng mức phần', 'number'],
    ['attendance_partial_rate', 'Hệ số mức phần (ví dụ 0.5 = 50%)', 'number'],
    ['attendance_max_absent', 'Số ngày vắng tối đa (vượt mức = 0đ thưởng chuyên cần)', 'number'],
    ['tet_base_amount', 'Mức thưởng cuối năm gốc (0 = lấy bằng lương cơ bản của từng nhân viên)', 'number'],
    ['tet_min_months', 'Thâm niên tối thiểu trong năm (tháng)', 'number'],
    ['tet_full_kpi_late_max', 'Hạng A: muộn không quá X lần (và không vắng)', 'number'],
    ['tet_kpi_rate_full', 'Hệ số hạng A (ví dụ 1.2)', 'number'],
    ['tet_kpi_normal_late_max', 'Hạng B: muộn không quá X lần (và vắng ≤ 1 ngày)', 'number'],
    ['tet_kpi_rate_normal', 'Hệ số hạng B (ví dụ 1.0)', 'number'],
    ['tet_kpi_rate_low', 'Hệ số hạng C còn lại (ví dụ 0.8)', 'number'],
    ['tet_max_absent', 'Vắng vượt số ngày này thì không hưởng thưởng cuối năm', 'number'],
    ['perf_rate_a', 'Thưởng hiệu suất hạng A: tỷ lệ lương cơ bản (0.1 = 10%)', 'number'],
    ['perf_rate_b', 'Thưởng hiệu suất hạng B: tỷ lệ lương cơ bản (0.05 = 5%)', 'number'],
    ['perf_min_ot_hours', 'Hạng A cần tăng ca tối thiểu (giờ/tháng)', 'number'],
    ['raise_6m_rate', 'Tăng lương sau 6 tháng thâm niên (0.05 = +5%)', 'number'],
    ['raise_1y_rate', 'Tăng lương sau 1 năm thâm niên (0.1 = +10%)', 'number'],
    ['raise_2y_rate', 'Tăng lương sau 2 năm thâm niên (0.15 = +15%)', 'number'],
  ];
  h += '<div class="card"><h2>Định mức lương &amp; phụ cấp theo chức danh</h2>' +
    '<p class="mut">Khi tạo nhân viên mới, hệ thống <b>tự điền lương cơ bản + phụ cấp</b> theo chức danh (HR vẫn sửa được). Khi bấm <b>Lưu &amp; áp</b> hoặc đổi chức danh, mức lương mới được ghi vào lịch sử theo ngày hiệu lực. Tăng lương thâm niên (6 tháng / 1 năm / 2 năm) tính trên lương cơ bản khởi tạo và tự ghi mốc tương lai.</p>' +
    '<div class="bar">Ngày hiệu lực khi áp (để trống = hôm nay): <input type="date" id="paEffDate" style="width:auto"></div>' +
    '<div class="tw"><table><tr><th>Chức danh</th><th>Lương cơ bản (VND/tháng)</th><th>Phụ cấp (VND/tháng)</th><th>Trong đó miễn thuế</th><th>Số NV đang giữ</th><th></th></tr>' +
    posRules.map(function (r) {
      return '<tr><td><b>' + esc(r.name) + '</b>' + (r.configured ? '' : ' <span class="tag t-wa">Chưa đặt định mức</span>') + '</td>' +
        '<td><input type="number" id="pa_base_' + r.position_id + '" value="' + esc(r.base_salary) + '" style="width:150px"></td>' +
        '<td><input type="number" id="pa_all_' + r.position_id + '" value="' + esc(r.allowance) + '" style="width:150px"></td>' +
        '<td><input type="number" id="pa_ex_' + r.position_id + '" value="' + esc(r.exempt_allowance) + '" style="width:130px"></td>' +
        '<td>' + r.headcount + '</td>' +
        '<td><button class="btn g s" onclick="posAllowSave(' + r.position_id + ')">Lưu &amp; áp</button></td></tr>';
    }).join('') + '</table></div></div>';
  h += '<div class="card"><h2>Quy chế thưởng chuyên cần, hiệu suất &amp; thưởng cuối năm</h2>' +
    '<p class="mut">Thưởng hiệu suất tự xếp hạng theo tháng: <b>A</b> = 0 muộn, 0 vắng, tăng ca ≥ ngưỡng; <b>B</b> = 0 vắng, muộn ≤ ngưỡng mức phần; <b>C</b> = còn lại. Thưởng cuối năm = Mức gốc × (số tháng thâm niên trong năm / 12) × hệ số chuyên cần cả năm (làm tròn nghìn đồng). Tháng vào làm có ngày ≤ 15 tính tròn tháng, sau ngày 15 tính từ tháng sau.</p>' +
    '<p class="mut">Thưởng cuối năm = Mức gốc × (số tháng thâm niên trong năm / 12) × hệ số chuyên cần cả năm (làm tròn nghìn đồng). Tháng vào làm có ngày ≤ 15 tính tròn tháng, sau ngày 15 tính từ tháng sau.</p>' +
    fields.map(function (f) {
      return '<label>' + f[1] + '</label><input type="' + f[2] + '" id="bp_' + f[0] + '" value="' + esc(policy[f[0]]) + '">';
    }).join('') +
    '<div style="margin-top:12px"><button class="btn" onclick="bonusPolicySave()">Lưu quy chế thưởng</button> ' +
    '<button class="btn g" onclick="syncTenureAll()">Đồng bộ mốc tăng lương thâm niên</button></div></div>';
  $('v').innerHTML = h;
}
async function posAllowSave(positionId) {
  try {
    var eff = $('paEffDate') ? $('paEffDate').value : '';
    var r = await api('/payroll/position-allowances/' + positionId, 'PUT', {
      base_salary: Number($('pa_base_' + positionId).value) || 0,
      allowance: Number($('pa_all_' + positionId).value) || 0,
      exempt_allowance: Number($('pa_ex_' + positionId).value) || 0,
      effective_from: eff, apply_now: true,
    });
    toast('Đã lưu định mức và áp cho ' + r.applied + ' nhân viên', 'success'); render();
  } catch (e) { fail(e); }
}
async function bonusPolicySave() {
  try {
    var body = {};
    document.querySelectorAll('[id^="bp_"]').forEach(function (el) { body[el.id.slice(3)] = Number(el.value); });
    await api('/payroll/bonus-policy', 'PUT', body);
    toast('Đã lưu quy chế thưởng & tăng lương', 'success'); render();
  } catch (e) { fail(e); }
}
async function syncTenureAll() {
  try {
    var r = await api('/payroll/salary/sync-tenure', 'POST', {});
    toast('Đã đồng bộ ' + r.updated + ' mốc tăng lương thâm niên', 'success'); render();
  } catch (e) { fail(e); }
}
async function bonusAutoOpen(pid, kind) {
  if (kind === 'performance') {
    try {
      var p = await api('/payroll/periods/' + pid + '/bonus-preview?kind=performance');
      bonusPreviewModal(pid, kind, p);
    } catch (e) { fail(e); }
    return;
  }
  if (kind === 'year_end') {
    modal('Thưởng cuối năm pro-rata', [['year', 'Năm tính thưởng (mặc định năm của kỳ lương)', 'number']], { year: Number(payMonth.slice(0, 4)) }, async function (v) {
      try {
        var p = await api('/payroll/periods/' + pid + '/bonus-preview?kind=year_end&year=' + encodeURIComponent(v.year || ''));
        closeM(); bonusPreviewModal(pid, kind, p);
      } catch (e) { return e.message; }
    }, '<p class="mut">Nếu kỳ lương chi thưởng vào tháng 1 hoặc Tết của năm sau, hãy nhập đúng năm tài chính vừa kết thúc (ví dụ kỳ 2027-01 chi thưởng năm 2026 thì nhập 2026).</p>', 'Xem đề xuất');
    return;
  }
  try {
    var preview = await api('/payroll/periods/' + pid + '/bonus-preview?kind=attendance');
    bonusPreviewModal(pid, kind, preview);
  } catch (e) { fail(e); }
}
function bonusPreviewModal(pid, kind, p) {
  window._bonusPrev = { pid: pid, kind: kind, items: p.items };
  var total = p.items.reduce(function (s, x) { return s + (x.amount > 0 ? Number(x.amount) : 0); }, 0);
  var html = '<p class="mut">Năm dữ liệu: <b>' + p.year + '</b> · Tổng dự kiến: <b>' + fmt(total) + 'đ</b>. Bạn có thể sửa tay từng ô số tiền trước khi ghi nhận. Chỉ những dòng có tiền &gt; 0 được ghi vào bảng lương.</p>' +
    '<div class="tw" style="max-height:420px;overflow:auto"><table><tr><th>Mã</th><th>Họ tên</th><th>Muộn</th><th>Vắng</th>' + (kind === 'year_end' ? '<th>Tháng TN</th>' : '') + (kind === 'performance' ? '<th>OT (giờ)</th><th>Hạng</th>' : '') + '<th>Số tiền (VND)</th><th>Căn cứ</th></tr>' +
    p.items.map(function (x) {
      return '<tr><td class="mut">' + esc(x.code) + '</td><td>' + esc(x.name) + '</td><td>' + x.late + '</td><td>' + x.absent + '</td>' +
        (kind === 'year_end' ? '<td>' + x.months + '</td>' : '') +
        (kind === 'performance' ? '<td>' + (x.ot_hours || 0) + '</td><td><b>' + esc(x.grade || '') + '</b></td>' : '') +
        '<td><input type="number" id="bi_amt_' + x.employee_id + '" value="' + esc(x.amount) + '" style="width:130px"></td>' +
        '<td class="mut" style="font-size:12px">' + esc(x.note) + '</td></tr>';
    }).join('') + '</table></div>' +
    '<div style="margin-top:12px"><button class="btn" onclick="bonusApplyNow()">Ghi nhận thưởng vào kỳ lương</button></div>';
  var title = kind === 'attendance' ? 'Đề xuất thưởng chuyên cần tháng ' + p.month
    : kind === 'performance' ? 'Đề xuất thưởng hiệu suất tháng ' + p.month
    : 'Đề xuất thưởng cuối năm ' + p.year;
  modal(title, [], {}, async function () {}, html, 'Đóng');
}
async function bonusApplyNow() {
  var w = window._bonusPrev;
  if (!w) return;
  try {
    var items = w.items.map(function (x) {
      var el = $('bi_amt_' + x.employee_id);
      return { employee_id: x.employee_id, amount: Number(el ? el.value : 0) || 0, note: x.note };
    });
    var r = await api('/payroll/periods/' + w.pid + '/bonus-apply', 'POST', { kind: w.kind, items: items });
    closeM();
    toast('Đã ghi nhận ' + r.applied + ' khoản thưởng (bấm Tính lương để cập nhật phiếu)', 'success');
    render();
  } catch (e) { fail(e); }
}

/* ================= CẤU HÌNH ================= */
var CFG = [
  ['Chấm công & nghỉ phép', [['work_start', 'Giờ bắt đầu làm việc (sau giờ này tính đi muộn)', 'time'], ['late_grace_minutes', 'Miễn trễ (phút): vào trong khoảng này vẫn tính đúng giờ, không trừ chuyên cần', 'number'], ['work_saturday', 'Thứ Bảy', 'select', [['0', 'Nghỉ'], ['1', 'Làm cả ngày']]], ['annual_leave_days', 'Số ngày phép năm', 'number'], ['office_ip_mode', 'Kiểm tra IP khi chấm công', 'select', [['off', 'Tắt'], ['warn', 'Cảnh báo nhưng vẫn cho chấm'], ['block', 'Chặn ngoài mạng văn phòng']]]]],
  ['Tăng ca', [['overtime_mode', 'Cách tính tiền tăng ca', 'select', [['require_approval', 'Theo đơn OT đã duyệt, giới hạn bởi giờ quét thực tế'], ['auto_from_scan', 'Tự tính theo giờ quét sau hết ca (không cần đơn)']]], ['ot_min_minutes', 'Số phút tăng ca tối thiểu mới tính (làm tròn xuống bước 30 phút)', 'number'], ['ot_weekday_rate', 'Hệ số tăng ca ngày thường (1.5 = 150%)', 'number'], ['ot_weekend_rate', 'Hệ số tăng ca ngày nghỉ hằng tuần (Chủ nhật; thứ Bảy nếu công ty nghỉ thứ Bảy)', 'number'], ['ot_holiday_rate', 'Hệ số tăng ca ngày lễ, Tết', 'number'], ['overtime_rate', 'Hệ số tăng ca chung dự phòng (dùng khi chưa cấu hình hệ số theo loại ngày)', 'number']]],
  ['Bảo hiểm & thuế TNCN', [['bhxh_rate', 'BHXH người lao động đóng (%)', 'number'], ['bhyt_rate', 'BHYT người lao động đóng (%)', 'number'], ['bhtn_rate', 'BHTN người lao động đóng (%)', 'number'],
    ['cap_bhxh', 'Trần lương đóng BHXH, BHYT (VND)', 'number'], ['cap_bhtn', 'Trần lương đóng BHTN (VND)', 'number'], ['personal_deduction', 'Giảm trừ bản thân (VND/tháng)', 'number'], ['dependent_deduction', 'Giảm trừ mỗi người phụ thuộc (VND/tháng)', 'number'],
    ['tax_brackets', 'Biểu thuế lũy tiến: "thu nhập tính thuế đến mức:thuế suất %", cách nhau dấu ;, bậc cuối dùng *', 'text']]],
  ['Tự động hóa tính lương & chốt lương', [
    ['payroll_auto_draft_enabled', 'Tự tạo kỳ lương & tự cập nhật phiếu nháp hằng ngày', 'select', [['1', 'Bật tự động'], ['0', 'Tắt']]],
    ['payroll_auto_draft_time', 'Giờ chạy tự động tính lương nháp hằng ngày', 'time'],
    ['payroll_auto_lock_enabled', 'Tự chốt kỳ lương tháng trước khi không có cảnh báo critical', 'select', [['1', 'Bật tự động'], ['0', 'Tắt']]],
    ['payroll_auto_lock_day', 'Ngày tự chốt hằng tháng (chốt cho kỳ tháng liền trước, từ 1 đến 28)', 'number'],
    ['payroll_auto_lock_time', 'Giờ chạy tự động chốt lương', 'time'],
  ]],
];
async function vCfg() {
  var attendanceMode = await api('/attendance-mode').catch(function () { return { mode: 'face_required', reason: '', until: null }; });
  var st = await api('/settings'), yr = new Date().getFullYear(), hol = await api('/holidays?year=' + yr), nets = await api('/office-networks'), myIp = await api('/my-ip'), h = '';
  CFG.forEach(function (sec) {
    h += '<div class="card"><h2>' + sec[0] + '</h2>';
    sec[1].forEach(function (f) {
      h += '<label>' + f[1] + '</label>' + (f[2] === 'select'
        ? '<select id="c_' + f[0] + '">' + f[3].map(function (o) { return '<option value="' + o[0] + '"' + (st[f[0]] === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>'
        : '<input id="c_' + f[0] + '" type="' + f[2] + '" value="' + esc(st[f[0]]) + '">');
    });
    h += '</div>';
  });
  h += '<div id="cfgmsg"></div><button class="btn" onclick="cfgSave()">Lưu cấu hình</button>' +
    '<p class="mut">Các mức mặc định theo quy định hiệu lực từ 01/7/2026 (giảm trừ 15,5 triệu / 6,2 triệu, biểu thuế 5 bậc, trần BHXH 50,6 triệu). Kế toán cần kiểm tra lại mỗi khi luật hoặc lương cơ sở thay đổi. Trần BHTN đang để theo lương tối thiểu vùng I, hãy sửa nếu công ty ở vùng khác.</p>' +
    '<div class="card" style="margin-top:16px"><h2>Ngày lễ năm ' + yr + '</h2>' + hol.map(function (x) {
      return '<div class="li"><span>' + dmy(x.date) + '/' + x.date.slice(0, 4) + ' – ' + esc(x.name) + '</span><button class="btn r s" onclick="holDel(\'' + x.date + '\')">Xóa</button></div>';
    }).join('') + (hol.length ? '' : '<p class="mut">Chưa nhập ngày lễ nào. Ngày lễ không tính vào công chuẩn và không bị tính vắng.</p>') +
    '<div class="bar" style="margin:10px 0 0"><input type="date" id="h_d" style="flex:none;width:auto"><input id="h_n" placeholder="Tên ngày lễ"><button class="btn" onclick="holAdd()">Thêm</button></div></div>';
  h += '<div class="card" style="margin-top:16px"><h2>Mạng văn phòng</h2><p class="mut">IP hiện tại: <strong>' + esc(myIp.ip || 'không xác định') + '</strong>. Chỉ bật Chặn sau khi khai báo đúng mạng.</p>' +
    '<div class="bar" style="margin:10px 0"><input id="netName" placeholder="Tên mạng, ví dụ: Văn phòng chính"><input id="netCidr" placeholder="CIDR, ví dụ: 192.168.1.0/24"><button class="btn" onclick="netAdd()">Thêm mạng</button><button class="btn g" onclick="netAddCurrent()">Thêm IP hiện tại</button></div>' +
    (nets.length ? nets.map(function (n) { return '<div class="li"><span><strong>' + esc(n.name) + '</strong> · ' + esc(n.cidr) + (Number(n.enabled) ? '' : ' · đang tắt') + '</span><button class="btn r s" onclick="netDel(' + n.id + ')">Xóa</button></div>'; }).join('') : '<p class="mut">Chưa có mạng nào được khai báo.</p>') + '</div>';
  h += '<div class="card" style="margin-top:16px"><h2>Chế độ chấm công</h2><p class="mut">Hiện tại: <strong>' + (attendanceMode.mode === 'emergency' ? 'Khẩn cấp' : 'Bắt buộc khuôn mặt') + '</strong>' + (attendanceMode.until ? ' · đến ' + esc(new Date(attendanceMode.until).toLocaleString()) : '') + '</p>' + (me.role === 'admin' ? '<div class="bar"><input id="emergencyReason" placeholder="Lý do khẩn cấp"><input id="emergencyUntil" type="datetime-local"><button class="btn acc" onclick="enableEmergency()">Bật khẩn cấp</button><button class="btn r" onclick="disableEmergency()">Tắt khẩn cấp</button></div>' : '<p class="mut">Chỉ Admin được bật hoặc tắt chế độ khẩn cấp.</p>') + '</div>';
  $('v').innerHTML = h;
}
async function enableEmergency() {
  var reason = $('emergencyReason').value.trim(), until = $('emergencyUntil').value;
  if (!until) { toast('Hãy chọn thời hạn khẩn cấp', 'error'); return; }
  try { await api('/attendance-mode', 'PUT', { mode: 'emergency', reason: reason, until: new Date(until).toISOString() }); toast('Đã bật chế độ chấm công khẩn cấp', 'success'); render(); } catch (e) { fail(e); }
}
async function disableEmergency() {
  try { await api('/attendance-mode', 'PUT', { mode: 'face_required' }); toast('Đã tắt chế độ khẩn cấp', 'success'); render(); } catch (e) { fail(e); }
}
async function cfgSave() {
  var o = {};
  CFG.forEach(function (sec) { sec[1].forEach(function (f) { o[f[0]] = $('c_' + f[0]).value; }); });
  try { await api('/settings', 'PUT', o); $('cfgmsg').innerHTML = '<div class="okm">Đã lưu cấu hình</div>'; toast('Đã lưu cấu hình','success'); }
  catch (e) { if (e.message !== '401') $('cfgmsg').innerHTML = '<div class="err">' + esc(e.message) + '</div>'; }
}
async function holAdd() {
  try { await api('/holidays', 'POST', { date: $('h_d').value, name: $('h_n').value }); render(); } catch (e) { fail(e); }
}
async function holDel(d) { try { await api('/holidays/' + d, 'DELETE'); render(); } catch (e) { fail(e); } }
async function netAdd() { try { await api('/office-networks', 'POST', { name: $('netName').value, cidr: $('netCidr').value }); toast('Đã thêm mạng văn phòng','success'); render(); } catch (e) { fail(e); } }
async function netAddCurrent() { try { await api('/office-networks/current', 'POST', { name: $('netName').value }); toast('Đã thêm IP hiện tại','success'); render(); } catch (e) { fail(e); } }
async function netDel(id) { if (!confirm('Xóa mạng văn phòng này?')) return; try { await api('/office-networks/' + id, 'DELETE'); render(); } catch (e) { fail(e); } }

/* ================= TĂNG CA ================= */
async function vOvertime() {
  var list = await api('/overtime');
  var h = '<div class="bar"><input id="otSearch" placeholder="Tìm tên hoặc mã nhân viên..." value="' + esc(otQ) + '" oninput="filterRender(\'otSearch\',\'otQ\',\'otPage\')">' +
    '<input type="month" style="width:auto;flex:none" value="' + esc(otMonth) + '" onchange="otMonth=this.value;otPage=1;render()">' +
    (me.role==='employee'?'':'<select style="width:auto" onchange="otDept=this.value;otPage=1;render()"><option value="">Tất cả phòng ban</option>'+depts.map(function(d){return '<option value="'+d.id+'"'+(String(d.id)===otDept?' selected':'')+'>'+esc(d.name)+'</option>'}).join('')+'</select>') +
    '<span class="sp"></span><button class="btn" onclick="otNew()">+ Gửi đề nghị tăng ca</button></div>';
  var filtered=list.filter(function(row){
    var query=otQ.trim().toLocaleLowerCase('vi');
    return (!query||[row.name,row.code].some(function(value){return String(value||'').toLocaleLowerCase('vi').indexOf(query)>=0}))
      &&(!otMonth||row.date.indexOf(otMonth+'-')===0)&&(!otDept||String(row.department_id)===otDept);
  });
  var page=pageData(filtered,otPage,10);otPage=page.page;
  h +=
    '<div class="card tw"><table><tr>' + (me.role === 'employee' ? '' : '<th>Nhân viên</th>') +
    '<th>Ngày</th><th>Số giờ</th><th>Lý do</th><th>Trạng thái</th><th>Phản hồi</th><th></th></tr>' +
    page.items.map(function (row) {
      return '<tr>' + (me.role === 'employee' ? '' : '<td><div class="who">' + avatar(row.name) + '<div><b>' + esc(row.name) + '</b><span class="mut">' + esc(row.department || '') + '</span></div></div></td>') +
        '<td>' + dmy(row.date) + '/' + row.date.slice(0, 4) + '</td><td>' + row.hours + ' giờ</td><td>' + esc(row.reason) + '</td><td>' + stTag(row.status) +
        '</td><td>' + esc(row.manager_note || '') + (row.decided_by ? '<div class="mut">' + esc(row.decided_by) + '</div>' : '') + '</td><td style="white-space:nowrap">' +
        (row.can_decide ? '<button class="btn s" onclick="otDecide(' + row.id + ',\'approve\')">Duyệt</button> <button class="btn r s" onclick="otDecide(' + row.id + ',\'reject\')">Từ chối</button>' : '') +
        (row.can_cancel ? '<button class="btn g s" onclick="otCancel(' + row.id + ')">Hủy</button>' : '') + '</td></tr>';
    }).join('') + (filtered.length ? '' : '<tr><td colspan="7" class="empty">Không tìm thấy đề nghị tăng ca phù hợp với bộ lọc.</td></tr>') +
    '</table>' + pageBar(page.page,page.count,page.total,'overtime') + '</div><p class="mut">Quy trình: nhân viên gửi đề nghị → quản lý phòng ban duyệt → HR xác nhận. Chỉ giờ đã được HR duyệt mới được đưa vào kỳ lương.</p>';
  $('v').innerHTML = h;
}
function otNew() {
  modal('Đề nghị tăng ca', [['date', 'Ngày tăng ca', 'date'], ['hours', 'Số giờ (0,5–12)', 'number'], ['reason', 'Lý do', 'area']], { date: thisMonth() + '-' + ('0' + new Date().getDate()).slice(-2), hours: 1 }, async function (value) {
    await api('/overtime', 'POST', { date: value.date, hours: Number(value.hours), reason: value.reason });
  }, '<p class="mut">Đề nghị sẽ cần quản lý và HR xác nhận trước khi được tính lương.</p>', 'Gửi đề nghị');
}
async function otDecide(id, action) {
  if(action==='reject'){
    modal('Từ chối đề nghị tăng ca',[['note','Lý do từ chối (không bắt buộc)','area']],{},async function(value){await api('/overtime/'+id+'/decide','PUT',{action:action,note:value.note})},'','Từ chối');
    return;
  }
  try { await api('/overtime/' + id + '/decide', 'PUT', { action: action, note: '' }); toast('Đã chuyển đề nghị sang bước tiếp theo','success'); render(); } catch (e) { fail(e); }
}
function otCancel(id) { modal('Hủy đề nghị tăng ca',[],{},async function(){await api('/overtime/'+id+'/cancel','PUT')},'<p>Bạn có chắc muốn hủy đề nghị tăng ca này không?</p>','Hủy đề nghị'); }

/* ================= BÁO CÁO ================= */
var reportMonth = thisMonth(), reportDept = '', alertMonth = thisMonth();
async function vReports() {
  var h = '<div class="bar"><input type="month" value="' + reportMonth + '" style="width:auto;flex:none" onchange="if(this.value){reportMonth=this.value;render()}">' +
    '<select style="width:auto" onchange="reportDept=this.value;render()"><option value="">Tất cả phòng ban</option>' +
    depts.map(function (dept) { return '<option value="' + dept.id + '"' + (String(dept.id) === reportDept ? ' selected' : '') + '>' + esc(dept.name) + '</option>'; }).join('') +
    '</select><span class="sp"></span><button class="btn g" onclick="reportCsv()">Xuất CSV</button></div>';
  var report = await api('/reports?month=' + encodeURIComponent(reportMonth) + '&department_id=' + encodeURIComponent(reportDept));
  h += '<div class="kpis">' + kpi('Nhân sự đang làm', report.headcount, 'theo bộ lọc','people') +
    kpi('Đi làm', report.attendance.present, 'ngày công trong tháng','check') +
    kpi('Vắng', report.attendance.absent, 'ngày công','doc') +
    kpi('Đi muộn', report.attendance.late, 'lượt','clock') +
    kpi('Thiếu check-out', report.attendance.missing_checkout, 'lượt cần rà soát','hourglass') +
    kpi('Tăng ca đã duyệt', report.overtime.hours, report.overtime.requests + ' đề nghị','clock') + '</div>';
  h += '<div class="grid"><div class="card"><h2>Nhân sự theo phòng ban</h2>' +
    (report.by_department.length ? bars(report.by_department.map(function (row) { return { n: row.name, v: row.count }; })) : '<p class="mut">Chưa có dữ liệu.</p>') +
    '</div><div class="card"><h2>Nhân sự theo trạng thái</h2>' +
    (report.by_status.length ? bars(report.by_status.map(function (row) { return { n: row.name, v: row.count }; })) : '<p class="mut">Chưa có dữ liệu.</p>') + '</div></div>';
  h += '<div class="card tw"><h2>Đơn nghỉ giao với tháng ' + reportMonth + '</h2><table><tr><th>Trạng thái</th><th>Số đơn</th><th>Số ngày</th></tr>' +
    report.leave.map(function (row) { return '<tr><td>' + stTag(row.status) + '</td><td>' + row.requests + '</td><td>' + row.days + '</td></tr>'; }).join('') +
    (report.leave.length ? '' : '<tr><td colspan="3" class="empty">Không có đơn nghỉ trong khoảng thời gian này.</td></tr>') + '</table></div>';
  if (report.payroll.length) {
    h += '<div class="card tw"><h2>Chi phí lương đã chốt</h2><table><tr><th>Phòng ban</th><th>Số phiếu</th><th>Tổng thu nhập</th><th>Thực nhận</th></tr>' +
      report.payroll.map(function (row) { return '<tr><td>' + esc(row.department || 'Chưa phân bổ') + '</td><td>' + row.headcount + '</td><td>' + fmt(row.gross) + '</td><td><b>' + fmt(row.net) + '</b></td></tr>'; }).join('') +
      '</table></div>';
  }
  $('v').innerHTML = h;
}
async function reportCsv() {
  try {
    var url = '/api/reports/export?month=' + encodeURIComponent(reportMonth) + '&department_id=' + encodeURIComponent(reportDept);
    var response = await fetch(url, { headers: { Authorization: 'Bearer ' + TOKEN } });
    if (!response.ok) throw new Error((await response.json().catch(function () { return {}; })).error || 'Không xuất được báo cáo');
    var link = document.createElement('a'), blob = URL.createObjectURL(await response.blob());
    link.href = blob; link.download = 'bao-cao-hr-' + reportMonth + '.csv'; document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(blob);
  } catch (error) { fail(error); }
}

/* ================= TRUNG TÂM CẢNH BÁO ================= */
async function vAlerts() {
  var result = await api('/alerts?month=' + encodeURIComponent(alertMonth));
  // The API uses critical/warning/info; keep the display aligned with it.
  result.summary = result.summary || {};
  result.summary.high = result.summary.critical ?? result.summary.high ?? 0;
  result.summary.medium = result.summary.warning ?? result.summary.medium ?? 0;
  var emergencyRecords = await api('/attendance/emergency-records?month=' + encodeURIComponent(alertMonth)).catch(function () { return []; });
  var h = '<div class="bar"><input type="month" value="' + alertMonth + '" style="width:auto;flex:none" onchange="if(this.value){alertMonth=this.value;render()}"><span class="sp"></span><button class="btn g" onclick="render()">Làm mới</button></div>';
  h += '<div class="kpis">' + kpi('Tổng cảnh báo', result.summary.total, 'tháng ' + result.month, 'doc') + kpi('Mức nghiêm trọng', result.summary.high, 'cần xử lý trước khi chốt','check') + kpi('Cảnh báo vừa', result.summary.medium, 'cần rà soát','clock') + kpi('Có thể chốt lương', result.can_lock ? 'Có' : 'Chưa', result.period ? result.period.status : 'Chưa tạo kỳ', 'pay') + '</div>';
  h += '<div class="card"><h2>Kiểm tra trước khi chốt kỳ lương</h2><p class="mut">Ngưỡng: đi muộn từ ' + result.thresholds.late + ' lần, vắng từ ' + result.thresholds.absence + ' ngày, tăng ca trên ' + result.thresholds.overtime_hours + ' giờ.</p>';
  if (!result.alerts.length) h += '<div class="okm">Không phát hiện cảnh báo trong tháng này.</div>';
  else h += '<div class="tw"><table><tr><th>Mức độ</th><th>Loại</th><th>Nhân viên</th><th>Nội dung</th><th>Trạng thái</th></tr>' + result.alerts.map(function (a) {
    var label = a.severity === 'high' ? 'Nghiêm trọng' : 'Rà soát';
    return '<tr><td><span class="tag ' + (a.severity === 'high' ? 't-bad' : 't-wa') + '">' + label + '</span></td><td>' + esc(a.type) + '</td><td>' + esc(a.employee_code || '-') + (a.employee_name ? ' · ' + esc(a.employee_name) : '') + '</td><td>' + esc(a.message) + '</td><td>' + (a.status === 'resolved' ? '<span class="tag t-ok">Đã xử lý</span>' : '<button class="btn g s" onclick="alertResolve(\'' + encodeURIComponent(a.id) + '\')">Đánh dấu xử lý</button>') + '</td></tr>';
  }).join('') + '</table></div>';
  h += '</div>';
  if (emergencyRecords.length) {
    h += '<div class="card"><h2>Rà soát chấm công khẩn cấp</h2><p class="mut">Các bản ghi này được tạo bằng chế độ khẩn cấp và cần HR/Admin kiểm tra từng bản ghi.</p>';
    h += emergencyRecords.map(function (row) {
      return '<div class="li"><span><b>' + esc(row.employee_id) + ' · ' + esc(row.date) + '</b><small class="mut">' + esc(row.check_in || '') + (row.check_out ? ' → ' + esc(row.check_out) : '') + ' · ' + esc(row.review_status || 'pending') + '</small></span>' + (row.review_status === 'reviewed' ? '<span class="tag t-ok">Đã rà soát</span>' : '<button class="btn g s" onclick="reviewEmergency(' + row.id + ')">Rà soát</button>') + '</div>';
    }).join('') + '</div>';
  }
  $('v').innerHTML = h;
}
async function alertResolve(id) { try { await api('/alerts/' + id + '/resolve', 'PUT', { resolved: true }); render(); } catch (e) { fail(e); } }
function reviewEmergency(id) { modal('Rà soát bản ghi chấm công khẩn cấp', [['note', 'Ghi chú rà soát', 'area']], {}, async function (v) { await api('/attendance/emergency-records/' + id + '/review', 'PUT', { note: v.note }); }, '<p class="mut">Bắt buộc ghi nhận kết quả kiểm tra.</p>', 'Lưu rà soát'); }

/* ================= THÔNG BÁO ================= */
async function vNotifications() {
  var result = await api('/notifications');
  $('v').innerHTML = '<div class="bar"><span class="mut">' + result.unread + ' thông báo chưa đọc</span><span class="sp"></span>' +
    (result.unread ? '<button class="btn g s" onclick="notifyReadAll()">Đánh dấu đã đọc tất cả</button>' : '') + '</div>' +
    '<div class="card">' + result.notifications.map(function (note) {
      return '<div class="li notification' + (note.read_at ? '' : ' unread') + '"><span><b>' + esc(note.title) + '</b><small class="mut">' + esc(note.message) + ' · ' + esc(note.created_at) + '</small></span>' +
        (note.read_at ? '' : '<button class="btn g s" onclick="notifyOpen(' + note.id + ',\'' + esc(note.href).replace(/'/g, '&#39;') + '\')">Xem</button>') + '</div>';
    }).join('') + (result.notifications.length ? '' : '<p class="empty">Bạn chưa có thông báo nào.</p>') + '</div>';
}
async function notifyOpen(id, href) {
  try {
    await api('/notifications/' + id + '/read', 'PUT');
    var view = { '/leave': 'leave', '/overtime': 'overtime', '/pay': 'pay' }[href];
    if (view) return go(view);
    render();
  } catch (error) { fail(error); }
}
async function notifyReadAll() {
  try { await api('/notifications/read-all', 'PUT'); render(); } catch (error) { fail(error); }
}

/* ================= HỒ SƠ - LỊCH SỬ ================= */
async function showHistory(employeeId) {
  try {
    var rows = await api('/history?employee_id=' + encodeURIComponent(employeeId));
    var html = '<div class="history-list">' + rows.map(function (row) {
      var changes = row.changes;
      var details = Object.keys(changes).map(function (field) {
        var value = changes[field];
        if (value && typeof value === 'object' && ('old' in value || 'new' in value)) {
          return '<tr><td>' + esc(field) + '</td><td>' + esc(value.old == null ? '—' : value.old) + '</td><td>' + esc(value.new == null ? '—' : value.new) + '</td></tr>';
        }
        return '<tr><td>' + esc(field) + '</td><td colspan="2">' + esc(JSON.stringify(value)) + '</td></tr>';
      }).join('');
      return '<div class="li"><span><b>' + (row.entity === 'salary' ? 'Thay đổi lương' : 'Hồ sơ nhân viên') + '</b><small class="mut">' +
        esc(row.created_at) + ' · ' + esc(row.actor_email) + '</small><table style="min-width:0;margin-top:8px"><tr><th>Nội dung</th><th>Trước</th><th>Sau</th></tr>' +
        details + '</table></span></div>';
    }).join('') + (rows.length ? '' : '<p class="empty">Chưa có thay đổi nào được ghi nhận.</p>') + '</div>';
    modal('Lịch sử · ' + esc(rows[0] ? rows[0].employee_name : 'Hồ sơ nhân viên'), [], {}, async function () {}, html, 'Đóng');
  } catch (error) { fail(error); }
}

/* ================= LUỒNG ĐĂNG KÝ KHUÔN MẶT CÓ HR DUYỆT ================= */
function faceStatusText(status, open, requiresReenrollment) {
  if (requiresReenrollment) return 'Cần đăng ký lại theo quy trình mới';
  if (status === 'approved' && open) return 'Đã duyệt · đã được HR mở quyền đăng ký lại';
  return ({ pending: 'Chờ HR duyệt', approved: 'Đã duyệt', rejected: 'Bị từ chối', re_enroll_pending: 'Chờ HR duyệt mẫu khuôn mặt mới', not_registered: 'Chưa đăng ký' }[status] || 'Chưa đăng ký');
}
function faceReviewStatusText(face) {
  if (face.status === 're_enroll_pending' && face.has_pending_image) return 'Chờ HR duyệt mẫu khuôn mặt mới';
  return faceStatusText(face.status, false, false);
}
async function kioskDeleteFace(employeeId) {
  if (!confirm('Xóa hẳn mẫu khuôn mặt của hồ sơ #' + employeeId + '? Nhân sự này sẽ không quét chấm công bằng mặt được nữa cho tới khi đăng ký lại, đồng thờ khuôn mặt đó được giải phóng để đăng ký cho tài khoản khác.')) return;
  try {
    await api('/kiosk/faces/' + employeeId, 'DELETE');
    toast('Đã xóa mẫu khuôn mặt', 'success');
    render();
  } catch (e) { fail(e); }
}
async function kioskDecision(employeeId, status) {
  var reason = '';
  if (status === 'rejected') { reason = prompt('Nhập lý do từ chối bắt buộc:') || ''; if (!reason.trim()) return toast('Phải nhập lý do từ chối.', 'error'); }
  try { await api('/kiosk/faces/' + employeeId, 'PUT', { status: status, reason: reason }); toast(status === 'approved' ? 'Đã duyệt khuôn mặt.' : 'Đã từ chối khuôn mặt.', 'success'); render(); } catch (e) { fail(e); }
}
async function kioskReopen(employeeId) {
  try { await api('/kiosk/faces/' + employeeId, 'PUT', { status: 'reopen' }); toast('Đã mở quyền chụp lại cho nhân viên.', 'success'); render(); } catch (e) { fail(e); }
}
function kioskRequestReEnroll(employeeId) {
  modal('Yêu cầu đăng ký lại khuôn mặt', [['reason', 'Lý do bắt buộc', 'area']], {}, async function (value) {
    if (!String(value.reason || '').trim()) throw new Error('Lý do đăng ký lại là bắt buộc');
    await api('/kiosk/faces/' + employeeId + '/re-enroll-request', 'POST', { reason: value.reason });
  }, '<p class="mut">Sau khi gửi yêu cầu, HR/Admin cần mở đăng ký lại và duyệt mẫu mới trước khi bạn dùng Kiosk.</p>', 'Gửi yêu cầu');
}
async function kioskReviewImage(employeeId) {
  try { var result = await api('/kiosk/faces/' + employeeId + '/image'); modal('Ảnh đối chiếu HR', [], {}, async function () {}, '<img src="' + esc(result.data_url) + '" alt="Ảnh khuôn mặt chờ duyệt" style="max-width:100%;max-height:420px;border-radius:12px">', 'Đóng'); } catch (e) { fail(e); }
}
/* ================= QUÉT KHUÔN MẶT TRONG HRM (đã đăng nhập) =================
   Khi mở tab: tự kiểm tra tài khoản đã có mẫu khuôn mặt chưa.
   - Chưa có mẫu  -> hiện luồng chụp 1 ảnh để đăng ký (không cần nhập email/mật khẩu vì đã đăng nhập).
   - Có mẫu rồi  -> chỉ hiện camera quét tự động (tự xác minh 1:1 rồi ghi lượt quét).
*/
var hrmKiosk = null;
var HRM_KIOSK_RESULT_MS = 4500;

function hrmKioskStop() {
  if (!hrmKiosk) return;
  var s = hrmKiosk;
  hrmKiosk = null;
  try { if (s.scanner) s.scanner.stop(); } catch (e) { /* bỏ qua */ }
  try { if (s.stream && window.FaceScan) FaceScan.stopStream(s.stream); } catch (e) { /* bỏ qua */ }
  if (s.resultTimer) clearTimeout(s.resultTimer);
  try { if (s.video) s.video.srcObject = null; } catch (e) { /* bỏ qua */ }
}
function hrmKioskStatus(text, cls) {
  var el = $('kStatus'); if (!el) return;
  el.textContent = text; el.className = 'kst ' + (cls || 'mut');
}
function hrmKioskFrame(cls) { var el = $('kFrame'); if (el) el.className = 'kf' + (cls ? ' ' + cls : ''); }
function hrmKioskHint(text) {
  var el = $('kHint'), txt = $('kHintText');
  if (!el) return;
  if (text === null) { el.className = 'kh hide'; return; }
  el.className = 'kh'; if (txt) txt.textContent = text;
}
function hrmKioskResult(html, cls) {
  var el = $('kResult'); if (!el) return;
  if (!html) { el.className = 'kres'; el.innerHTML = ''; return; }
  el.innerHTML = html; el.className = 'kres show ' + (cls || 'ok');
}
function hrmEkycRing(progress) {
  var el = $('kEkycRing'); if (!el) return;
  var p = Math.max(0, Math.min(1, Number(progress) || 0));
  el.setAttribute('stroke-dashoffset', String((100 - p * 100).toFixed(2)));
}
function hrmEkycTip(text, cls) {
  var el = $('kEkycTip'); if (!el) return;
  el.textContent = text;
  el.className = 'ekyc-tip' + (cls ? ' ' + cls : '');
}
function hrmKioskApi(path, body) {
  return fetch('/api' + path, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}),
    body: JSON.stringify(body || {}),
  }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (d) {
      if (r.status === 401 && TOKEN) {
        setTok(null); me = null; authUI('login', 'Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại');
        var expired = new Error('401'); expired.status = 401; throw expired;
      }
      if (!r.ok) {
        var error = new Error(d.error || ('Yêu cầu thất bại (' + r.status + ')'));
        error.status = r.status; throw error;
      }
      return d;
    });
  });
}
function hrmKioskConsentGiven(s) {
  var box = $('kConsent');
  return Boolean(s.consentedAt || (box && box.checked));
}
function hrmKioskPromptConsent(s) {
  if (s.scanner) s.scanner.pause();
  s.holdProgress = 0;
  hrmEkycRing(0);
  hrmKioskFrame('');
  hrmKioskStatus('Bước 1: Vui lòng tích ô đồng ý xử lý dữ liệu khuôn mặt phía trên để bắt đầu nhận diện', 'wa');
  hrmEkycTip('Hãy tích đồng ý trước — hệ thống chưa bắt đầu quét/đăng ký', 'warn');
}
function hrmKioskConsentChanged() {
  var s = hrmKiosk;
  if (!s || s.mode !== 'enroll') return;
  if (hrmKioskConsentGiven(s)) {
    if (s.busy) return;
    if (s.stream && s.scanner) {
      hrmEkycRing(0);
      hrmKioskStatus('Đã đồng ý — hệ thống bắt đầu nhận diện, hãy đưa mặt vào khung oval', 'ok');
      hrmEkycTip('Thẳng mặt, mắt nhìn thẳng vào màn hình', 'ok');
      s.scanner.resume({ requireLeave: false, delayMs: 300 });
      s.scanner.start();
    } else {
      hrmKioskStatus('Đưa khuôn mặt vào trước camera — hệ thống tự chụp và đăng ký', 'mut');
    }
  } else if (!s.busy) {
    hrmKioskPromptConsent(s);
  }
}
function hrmKioskApplyMode(mode) {
  var s = hrmKiosk; if (!s) return;
  s.mode = mode;
  var scanBtn = $('kScanBtn'), enrollBtn = $('kEnrollBtn');
  var toggleBtn = $('kToggleBtn');
  var consentRow = $('kConsentRow'), consentSaved = $('kConsentSaved');
  if (scanBtn) { scanBtn.style.display = mode === 'scan' ? '' : 'none'; scanBtn.disabled = !s.stream || mode !== 'scan' || s.busy; }
  if (enrollBtn) { enrollBtn.style.display = mode === 'enroll' ? '' : 'none'; enrollBtn.disabled = !s.stream || mode !== 'enroll' || s.busy; }
  if (toggleBtn) toggleBtn.textContent = mode === 'enroll' ? 'Quay lại quét khuôn mặt' : 'Cập nhật khuôn mặt';
  if (consentRow) consentRow.style.display = (mode === 'enroll' && !s.consentedAt) ? '' : 'none';
  if (consentSaved) consentSaved.style.display = (mode === 'enroll' && s.consentedAt) ? '' : 'none';
  var ekyc = $('kEkyc'); if (ekyc) ekyc.style.display = mode === 'enroll' ? '' : 'none';
  hrmKioskFrame('');
  hrmEkycRing(0);
  hrmKioskResult('');
  if (mode === 'enroll') {
    var consentBox = $('kConsent');
    if (consentBox) consentBox.onchange = hrmKioskConsentChanged;
    if (s.stream) {
      hrmKioskHint(null);
      if (s.scanner) { s.scanner.resume({ requireLeave: false }); s.scanner.start(); }
      if (!hrmKioskConsentGiven(s)) {
        hrmKioskPromptConsent(s);
      } else {
        hrmKioskStatus('Đưa khuôn mặt vào trước camera — hệ thống tự chụp và đăng ký', 'mut');
        hrmEkycTip('Thẳng mặt, mắt nhìn thẳng vào màn hình', 'ok');
      }
    } else hrmKioskHint('Đang mở camera…');
    return;
  }
  if (s.stream) {
    hrmKioskHint(null);
    hrmKioskStatus('Đang chờ khuôn mặt…', 'mut');
    if (s.scanner) { s.scanner.resume({ requireLeave: false }); s.scanner.start(); }
  } else {
    hrmKioskHint('Đang mở camera…');
  }
}
function hrmKioskStart(options) {
  var video = $('kVideo');
  if (!video || !window.FaceScan) return;
  var s = {
    video: video, stream: null, scanner: null, mode: options.mode, busy: false,
    faceState: options.faceState || {},
    consentedAt: Boolean(options.faceState && options.faceState.consented_at),
    resultTimer: null, holdProgress: 0,
  };
  hrmKiosk = s;
  s.scanner = FaceScan.createScanner({
    video: video,
    presenceUrl: '/api/kiosk/presence',
    intervalMs: 350, hitsNeeded: 2, emptyNeeded: 2,
    headers: function () { return TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}; },
    holdMs: function () { return s.mode === 'enroll' ? 2500 : 0; },
    requireReady: function () { return s.mode === 'enroll'; },
    onHold: function (progress, data) {
      s.holdProgress = progress;
      if (s.mode === 'enroll' && !s.busy && hrmKioskConsentGiven(s)) hrmEkycRing(progress);
    },
    onGuide: function (data) {
      if (s.mode !== 'enroll' || s.busy) return;
      if (!hrmKioskConsentGiven(s)) {
        hrmEkycTip('Tích ô đồng ý phía trên để bắt đầu nhận diện', 'warn');
        return;
      }
      if (s.holdProgress > 0) {
        hrmEkycTip('Giữ yên — tự chụp sau ' + Math.max(1, Math.ceil((1 - s.holdProgress) * 2.5)) + ' giây', 'ok');
      } else if (data.hint) {
        hrmEkycTip(data.hint, data.ready ? 'ok' : 'warn');
      } else {
        hrmEkycTip(data.face ? 'Thẳng mặt, mắt nhìn thẳng vào màn hình' : 'Đưa khuôn mặt vào giữa khung oval', 'warn');
      }
    },
    onPresent: function () {
      if (s.mode === 'enroll') {
        if (!hrmKioskConsentGiven(s)) { hrmKioskPromptConsent(s); return; }
        hrmEkycRing(1);
        hrmEkycTip('Đang chụp và lưu mẫu khuôn mặt…', 'ok');
        hrmEnrollNow(false);
      } else hrmScanNow(false);
    },
    onWaiting: function () {
      if (hrmKiosk !== s || s.busy || !s.stream) return;
      if (s.mode === 'scan') hrmKioskStatus('Đang chờ khuôn mặt…', 'mut');
      else if (s.mode === 'enroll') {
        hrmKioskStatus(hrmKioskConsentGiven(s)
          ? 'Đưa khuôn mặt vào trước camera — hệ thống tự chụp và đăng ký'
          : 'Vui lòng tích ô đồng ý xử lý dữ liệu khuôn mặt phía trên để bắt đầu đăng ký', 'mut');
      }
    },
    onError: function (error) {
      if (hrmKiosk !== s) return;
      if (error && error.status === 401) { hrmKioskStop(); return; }
      if (!s.busy && error && error.status === 429) {
        hrmKioskStatus('Hệ thống đang bận, vui lòng đợi giây lát…', 'mut');
      }
    },
  });
  hrmKioskStartCamera();
}
async function hrmKioskStartCamera() {
  var s = hrmKiosk; if (!s) return;
  if (s.resultTimer) { clearTimeout(s.resultTimer); s.resultTimer = null; }
  if (s.scanner) s.scanner.stop();
  if (s.stream && window.FaceScan) { FaceScan.stopStream(s.stream); s.stream = null; }
  s.busy = false;
  hrmKioskFrame(''); hrmKioskResult(''); hrmKioskHint('Đang mở camera…');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    hrmKioskHint('Trình duyệt chưa hỗ trợ camera. Hãy mở trên localhost/HTTPS và cấp quyền camera.');
    hrmKioskStatus('Không mở được camera', 'bad');
    return;
  }
  try {
    var stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false,
    });
    if (hrmKiosk !== s) { FaceScan.stopStream(stream); return; }
    s.stream = stream;
    s.video.srcObject = stream;
    await s.video.play();
    if (hrmKiosk !== s) return;
    hrmKioskApplyMode(s.mode);
  } catch (error) {
    if (hrmKiosk !== s) return;
    hrmKioskHint('Không mở được camera: ' + (error && error.message ? error.message : error));
    hrmKioskStatus('Không mở được camera. Hãy cấp quyền camera cho trình duyệt rồi bấm "Bật lại camera".', 'bad');
  }
}
function hrmKioskToggleMode() {
  var s = hrmKiosk; if (!s || s.busy) return;
  hrmKioskApplyMode(s.mode === 'scan' ? 'enroll' : 'scan');
}
function hrmKioskRefreshToday(punch) {
  var el = $('kToday'); if (!el) return;
  el.innerHTML = 'Hôm nay: vào lúc <strong>' + esc(punch.check_in || '—') + '</strong> · ra lúc <strong>' + esc(punch.check_out || 'chưa ra') + '</strong>' +
    (punch.scans ? ' · ' + esc(punch.scans) + ' lượt quét' : '') + '.';
}
async function hrmScanNow(manual) {
  var s = hrmKiosk;
  if (!s || s.busy || s.mode !== 'scan' || !s.stream || !s.video.videoWidth) return;
  if (s.scanner) s.scanner.pause();
  s.busy = true;
  if (s.resultTimer) { clearTimeout(s.resultTimer); s.resultTimer = null; }
  var scanBtn = $('kScanBtn'); if (scanBtn) scanBtn.disabled = true;
  hrmKioskFrame('scanning'); hrmKioskResult(''); hrmKioskHint(null);
  hrmKioskStatus('Đang xác minh khuôn mặt…', 'mut');
  var holdMs = HRM_KIOSK_RESULT_MS, backoffMs = 0, requireLeave = true;
  try {
    var frames = [];
    for (var i = 0; i < 3; i++) {
      if (i > 0) await new Promise(function (resolve) { setTimeout(resolve, 100); });
      frames.push(FaceScan.captureFrame(s.video, 0.82));
    }
    if (hrmKiosk !== s) return;
    var challenge = await hrmKioskApi('/kiosk/challenge', { action: 'scan' });
    var verified = await hrmKioskApi('/kiosk/verify', {
      challenge_id: challenge.challenge_id, nonce: challenge.nonce, action: 'scan', frames: frames,
    });
    if (hrmKiosk !== s) return;
    if (!verified.matched || !verified.kiosk_proof) {
      hrmKioskFrame('bad');
      hrmKioskStatus('Không khớp khuôn mặt với mẫu đã đăng ký', 'bad');
      hrmKioskResult('<span class="name">Chưa xác minh được</span><span class="meta">Hệ thống đang tự quét lại ngay — bạn không cần bước ra khỏi camera. Hãy nhìn thẳng vào camera, đủ sáng; nếu ngoại hình đổi nhiều hãy bấm "Cập nhật khuôn mặt".</span>', 'bad');
      holdMs = 800; requireLeave = false;
    } else {
      var punch = await hrmKioskApi('/kiosk/scan-punch', { kiosk_proof: verified.kiosk_proof });
      if (hrmKiosk !== s) return;
      if (punch.ok) {
        hrmKioskFrame('ok');
        hrmKioskStatus('Đã chấm công · ' + (punch.time || '') + (punch.shift_name ? ' · ' + punch.shift_name : ''), 'ok');
        var meta = 'Đã xác nhận ' + esc(punch.time || '') +
          (punch.ot_hours > 0 ? '<br>Giờ tăng ca ghi nhận: ' + esc(punch.ot_hours) + ' giờ' : '');
        hrmKioskResult('<span class="name">' + esc(me && me.name ? me.name : 'Bạn') + '</span><span class="meta">' + meta + '</span>', 'ok');
        holdMs = 6000;
        hrmKioskRefreshToday(punch);
      } else {
        hrmKioskFrame('bad');
        var outsideMessage = punch.message || 'Giờ quét ngoài khung ca được gán';
        hrmKioskStatus(outsideMessage, 'bad');
        hrmKioskResult('<span class="name">Ngoài khung ca</span><span class="meta">' + esc(outsideMessage) + '</span>', 'wa');
        holdMs = 6000;
      }
    }
  } catch (error) {
    if (hrmKiosk !== s) return;
    if (error && error.status === 401) return;
    hrmKioskFrame('bad');
    var message = error && error.message ? error.message : 'Không thể kết nối máy chủ';
    hrmKioskStatus(message, 'bad');
    hrmKioskResult('<span class="name">Chưa thành công</span><span class="meta">' + esc(message) + '</span>', 'bad');
    holdMs = 1800; requireLeave = false;
    if (error && error.status === 429) backoffMs = 15000;
  }
  if (hrmKiosk !== s) return;
  if (s.resultTimer) clearTimeout(s.resultTimer);
  s.resultTimer = setTimeout(function () {
    s.resultTimer = null;
    if (hrmKiosk !== s || s.mode !== 'scan') return;
    s.busy = false;
    hrmKioskFrame('');
    if (s.stream) hrmKioskHint(null);
    var btn = $('kScanBtn'); if (btn) btn.disabled = !s.stream;
    if (s.scanner) s.scanner.resume({ requireLeave: requireLeave, delayMs: backoffMs || 0 });
    if (!requireLeave) hrmKioskStatus('Không khớp — hệ thống đang quét lại ngay…', 'mut');
  }, holdMs);
}
async function hrmEnrollNow() {
  var s = hrmKiosk;
  if (!s || s.busy || s.mode !== 'enroll' || !s.stream || !s.video.videoWidth) return;
  if (s.scanner) s.scanner.pause();
  var consentBox = $('kConsent');
  var consentGiven = s.consentedAt || Boolean(consentBox && consentBox.checked);
  if (!consentGiven) {
    s.busy = false;
    hrmKioskPromptConsent(s);
    hrmKioskResult('<span class="name">Chưa đăng ký khuôn mặt</span><span class="meta">Bạn chưa tích đồng ý xử lý dữ liệu khuôn mặt. Hệ thống đã tạm dừng quét — hãy tích ô đồng ý phía trên camera, hệ thống sẽ tự bắt đầu ngay.</span>', 'wa');
    if (enrollBtn) enrollBtn.disabled = !s.stream;
    return;
  }
  s.busy = true;
  var enrollBtn = $('kEnrollBtn'); if (enrollBtn) enrollBtn.disabled = true;
  hrmKioskFrame('scanning'); hrmKioskResult(''); hrmKioskHint(null);
  hrmKioskStatus('Đã thấy khuôn mặt — đang chụp và kiểm tra…', 'mut');
  try {
    var frame = FaceScan.captureFrame(s.video, 0.85);
    var result = await hrmKioskApi('/kiosk/enroll', { frames: [frame], consent: consentGiven });
    if (hrmKiosk !== s) return;
    s.consentedAt = true;
    s.busy = false;
    hrmKioskFrame('ok');
    hrmKioskStatus(result.status === 'approved' ? (result.reenroll ? 'Cập nhật khuôn mặt thành công' : 'Đăng ký thành công') : 'Đã gửi HR duyệt mẫu mới', result.status === 'approved' ? 'ok' : 'mut');
    hrmKioskResult('<span class="name">' + esc(me && me.name ? me.name : 'Bạn') + '</span><span class="meta">' +
      (result.status === 'approved'
        ? (result.reenroll
          ? 'Hệ thống xác nhận là chính bạn — mẫu khuôn mặt mới đã tự động thay thế mẫu cũ và sẵn sàng chấm công.'
          : 'Mẫu khuôn mặt đã được tự động duyệt. Hệ thống chuyển sang chế độ quét.')
        : 'Khuôn mặt mới không khớp mẫu cũ nên hệ thống chuyển HR xác minh (chỉ các ca này mới cần HR). Mẫu cũ của bạn vẫn quét chấm công bình thường.') + '</span>', 'ok');
    s.resultTimer = setTimeout(function () {
      s.resultTimer = null;
      if (hrmKiosk !== s) return;
      vKiosk();
    }, 2500);
  } catch (error) {
    if (hrmKiosk !== s) return;
    if (error && error.status === 401) return;
    s.busy = false;
    hrmKioskFrame('bad');
    var message = error && error.message ? error.message : 'Đăng ký thất bại';
    hrmKioskStatus(message, 'bad');
    hrmKioskResult('<span class="name">Chưa đăng ký được</span><span class="meta">' + esc(message) + '</span>', 'bad');
    hrmEkycRing(0);
    hrmEkycTip('Chỉnh lại tư thế — hệ thống sẽ tự thử lại', 'warn');
    if (enrollBtn) enrollBtn.disabled = !s.stream;
    // Lỗi chất lượng/ánh sáng: tự thử lại sau 4 giây khi vẫn đứng trước cam.
    // Lỗi trùng mặt/trạng thái/429: chờ rởi khung rồi quay lại mới thử tiếp.
    var status = error && error.status;
    var delayMs = status === 429 ? 15000 : 4000;
    var requireLeave = status === 409 || status === 403 || status === 429;
    if (s.scanner) s.scanner.resume({ requireLeave: requireLeave, delayMs: delayMs });
  }
}

async function vKiosk() {
  hrmKioskStop();
  var faceState = await api('/kiosk/face').catch(function () { return { status: 'not_registered' }; });
  var reviewFaces = mng() ? await api('/kiosk/faces').catch(function () { return []; }) : [];
  var attendanceState = await api('/attendance/today').catch(function () { return { employee: false }; });
  var hasTemplate = faceState.status === 'approved' || faceState.status === 're_enroll_pending';
  var canEnroll = faceState.status === 'not_registered' || faceState.status === 'rejected'
    || faceState.requires_reenrollment === true || faceState.reenroll_allowed === true;
  var statusText = faceStatusText(faceState.status, faceState.reenroll_allowed, faceState.requires_reenrollment);
  var attendanceMessage = '';
  if (!attendanceState.employee) {
    attendanceMessage = 'Tài khoản chưa có hồ sơ nhân viên để chấm công.';
  } else if (!attendanceState.check_in) {
    attendanceMessage = 'Hôm nay bạn chưa chấm công. Hãy đứng trước camera để quét.';
  } else {
    attendanceMessage = 'Hôm nay: vào lúc <strong>' + esc(attendanceState.check_in) + '</strong> · ra lúc <strong>' + esc(attendanceState.check_out || 'chưa ra') + '</strong>.';
  }
  var reviewWaiting = faceState.status === 're_enroll_pending' && Boolean(faceState.has_pending_image);
  var intro = '';
  if (hasTemplate) {
    intro = '<p class="mut">Tài khoản đã có mẫu khuôn mặt. Bạn chỉ cần đứng trước camera — hệ thống tự xác minh và ghi giờ vào/ra. Muốn đổi mẫu (kiểu tóc, đeo kính, thay đổi ngoại hình…), bấm <b>Cập nhật khuôn mặt</b>: hệ thống tự đối chiếu với mẫu hiện tại và <b>cập nhật ngay nếu là chính bạn</b>, không phải chờ HR duyệt.</p>';
  } else if (canEnroll) {
    intro = '<p class="mut">Tài khoản chưa có mẫu khuôn mặt. Chỉ cần tích đồng ý và <b>đưa khuôn mặt vào trước camera</b> — hệ thống tự nhận diện, chụp và đăng ký trong vài giây, không cần bấm nút (mẫu rõ và không trùng sẽ được tự động duyệt ngay).</p>';
  } else if (faceState.status === 'pending') {
    intro = '<p class="mut">Mẫu khuôn mặt đang chờ HR xác minh. Bạn có thể quét ngay sau khi mẫu được duyệt.</p>';
  } else {
    intro = '<p class="mut">' + esc(statusText) + '</p>';
  }
  var rejectedNote = (faceState.status === 'rejected' && faceState.rejection_reason)
    ? '<p class="err">Lý do từ chối: ' + esc(faceState.rejection_reason) + '</p>' : '';
  var reenrollNote = '';
  if (reviewWaiting) {
    reenrollNote = '<p class="mut">Mẫu khuôn mặt mới đang chờ HR xác minh; mẫu hiện tại của bạn vẫn quét chấm công bình thường.</p>';
  } else if (faceState.reenroll_allowed) {
    reenrollNote = '<p class="mut">Bạn có thể chụp mẫu khuôn mặt mới ngay hoặc tiếp tục quét bằng mẫu cũ.</p>';
  }
  var consentLine = faceState.consented_at
    ? 'Bạn đã đồng ý xử lý dữ liệu khuôn mặt lúc ' + esc(new Date(faceState.consented_at).toLocaleString('vi-VN')) + ' — không cần tích lại.'
    : '';
  var cameraBlock = '';
  if (hasTemplate || canEnroll) {
    var consentBoxStyle = (!hasTemplate && !faceState.consented_at) ? 'display:block;margin:0 0 10px' : 'display:none;margin:0 0 10px';
    var consentSavedStyle = (!hasTemplate && faceState.consented_at) ? 'margin:0 0 10px' : 'display:none;margin:0 0 10px';
    cameraBlock = '<div class="kwrap" style="margin-top:14px">' +
      '<div>' +
        '<div id="kConsentRow" style="' + consentBoxStyle + '"><label class="kconsent" style="background:#fff8e6;border:1.5px solid #f0b429;border-radius:10px;padding:12px 14px;margin-top:0;font-size:14px;line-height:1.45;color:#1f2937"><input type="checkbox" id="kConsent" style="width:18px;height:18px;margin-top:2px;flex:none"> <span><strong style="color:#b45309">Bước 1 — Tích đồng ý trước khi quét:</strong> Tôi đồng ý để hệ thống xử lý dữ liệu khuôn mặt nhằm xác minh chấm công. Ảnh chỉ xử lý nội bộ, không lưu ảnh thô, mẫu được mã hóa và xóa khi nghỉ việc.</span></label></div>' +
        '<div id="kConsentSaved" class="mut" style="' + consentSavedStyle + '">' + consentLine + '</div>' +
        '<div class="kf" id="kFrame"><video id="kVideo" muted playsinline autoplay></video>' +
          '<div class="ekyc" id="kEkyc" style="display:none">' +
            '<svg class="ekyc-svg" viewBox="0 0 400 300" preserveAspectRatio="none">' +
              '<defs><mask id="kEkycMask"><rect width="400" height="300" fill="white"/><ellipse cx="200" cy="146" rx="86" ry="106" fill="black"/></mask></defs>' +
              '<rect width="400" height="300" fill="rgba(6,20,32,0.6)" mask="url(#kEkycMask)"/>' +
              '<ellipse cx="200" cy="146" rx="86" ry="106" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="2.5" stroke-dasharray="6 5"/>' +
              '<path id="kEkycRing" d="M 200 40 A 86 106 0 1 1 200 252 A 86 106 0 1 1 200 40" pathLength="100" fill="none" stroke="#22c55e" stroke-width="5" stroke-linecap="round" stroke-dasharray="100" stroke-dashoffset="100"/>' +
            '</svg>' +
            '<div class="ekyc-scan" id="kEkycScan"></div>' +
            '<div class="ekyc-tip" id="kEkycTip">Thẳng mặt, mắt nhìn thẳng vào màn hình</div>' +
          '</div>' +
          '<div class="kh" id="kHint"><span id="kHintText">Đang mở camera…</span></div></div>' +
        '<div class="kst mut" id="kStatus">Sẵn sàng</div>' +
        '<div class="kres" id="kResult"></div>' +
        '<div class="bar" style="margin-top:12px;flex-wrap:wrap">' +
          '<button class="btn" id="kScanBtn" onclick="hrmScanNow(true)" style="display:none" disabled>Quét ngay</button>' +
          '<button class="btn" id="kEnrollBtn" onclick="hrmEnrollNow()" style="display:none" disabled>Chụp &amp; đăng ký</button>' +
          '<button class="btn g" onclick="hrmKioskStartCamera()">Bật lại camera</button>' +
          (hasTemplate && !reviewWaiting ? '<button class="btn g" id="kToggleBtn" onclick="hrmKioskToggleMode()">Cập nhật khuôn mặt</button>' : '') +
        '</div>' +
      '</div>' +
      '<div>' +
        '<h3 style="margin-top:0">Hôm nay</h3>' +
        '<p id="kToday">' + attendanceMessage + '</p>' +
        '<p class="mut">Hệ thống tự lấy giờ vào đầu tiên và giờ ra cuối cùng trong ngày; quét nhiều lần vẫn được, giờ tăng ca tính tự động theo ca.</p>' +
        '<p class="mut">Trạng thái khuôn mặt: <strong>' + esc(statusText) + '</strong></p>' +
      '</div>' +
    '</div>';
  }
  var h = '<div class="card"><h2>Quét khuôn mặt chấm công</h2>' +
    intro + rejectedNote + reenrollNote + cameraBlock + '</div>';
  $('v').innerHTML = h;
  if (hasTemplate || canEnroll) {
    hrmKioskStart({ faceState: faceState, mode: hasTemplate ? 'scan' : 'enroll' });
  }
  if (mng()) {
    var pendingCount = reviewFaces.filter(function (face) { return face.status === 'pending' || face.status === 're_enroll_pending'; }).length;
    var faceRows = reviewFaces.map(function (face) {
      var image = face.status === 'pending' || face.status === 're_enroll_pending'
        ? '<button class="btn g s" onclick="kioskReviewImage(' + face.employee_id + ')">Xem ảnh</button>'
        : '<span class="mut">Ảnh đã xóa</span>';
      var duplicateWarning = Array.isArray(face.possible_duplicate_with) && face.possible_duplicate_with.length
        ? '<small class="err" style="display:block">Khả năng trùng, cần HR xác minh với: ' + face.possible_duplicate_with.map(function (duplicate) {
          return esc((duplicate.code ? duplicate.code + ' · ' : '') + (duplicate.name || ('nhân viên #' + duplicate.employee_id)));
        }).join(', ') + '. Check-in/out bị khóa với hồ sơ này.</small>'
        : '';
      var actions = face.status === 'pending'
          ? '<button class="btn s" onclick="kioskDecision(' + face.employee_id + ',\'approved\')">Duyệt</button> <button class="btn r s" onclick="kioskDecision(' + face.employee_id + ',\'rejected\')">Từ chối</button>'
          : face.status === 're_enroll_pending' && face.has_pending_image
            ? '<button class="btn s" onclick="kioskDecision(' + face.employee_id + ',\'approved\')">Duyệt</button> <button class="btn r s" onclick="kioskDecision(' + face.employee_id + ',\'rejected\')">Từ chối</button>'
          : face.status === 're_enroll_pending'
            ? '<button class="btn g s" onclick="kioskReopen(' + face.employee_id + ')">Mở đăng ký lại</button> <button class="btn r s" onclick="kioskDecision(' + face.employee_id + ',\'rejected\')">Từ chối yêu cầu</button>'
            : face.status === 'approved' && Array.isArray(face.possible_duplicate_with) && face.possible_duplicate_with.length
              ? '<button class="btn r s" onclick="kioskDecision(' + face.employee_id + ',\'rejected\')">Tạm khóa mẫu trùng</button>'
              : '<span class="mut">—</span>';
      var deleteFaceBtn = '<button class="btn r s" style="margin-left:4px" title="Xóa hẳn mẫu khuôn mặt này để giải phóng cho tài khoản mới" onclick="kioskDeleteFace(' + face.employee_id + ')">Xóa mẫu</button>';
      return '<div class="li"><span><strong>' + esc(face.employee.code + ' · ' + face.employee.name) + '</strong><small class="mut">' +
        esc(faceReviewStatusText(face)) + ' · đã cập nhật ' + face.version +
        '</small>' + duplicateWarning + '</span><span>' + image + ' ' + actions + ' ' + deleteFaceBtn + '</span></div>';
    }).join('');
    // Thêm thẻ mới thay vì += vào #v để không tạo lại thẻ <video> đang chạy camera.
    var reviewCard = document.createElement('div');
    reviewCard.className = 'card';
    reviewCard.style.marginTop = '16px';
    reviewCard.innerHTML = '<h2>Danh sách khuôn mặt <span class="tag t-wa">' +
      pendingCount + ' cần xử lý</span></h2><p class="mut">Đa số mẫu được tự động duyệt. Bảng này chỉ còn các ca bất thường (ảnh không đạt, trùng mặt, đăng ký lại) cần HR xác minh.</p>' + (faceRows || '<p class="empty">Chưa có hồ sơ khuôn mặt nào.</p>');
    $('v').appendChild(reviewCard);
  }
}
