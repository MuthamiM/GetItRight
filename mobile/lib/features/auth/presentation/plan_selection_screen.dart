import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';
import '../../../core/network/api_client.dart';

class PlanSelectionScreen extends StatefulWidget {
  final Map<String, dynamic> userData;
  final VoidCallback onProceed;

  const PlanSelectionScreen({
    super.key,
    required this.userData,
    required this.onProceed,
  });

  @override
  State<PlanSelectionScreen> createState() => _PlanSelectionScreenState();
}

class _PlanSelectionScreenState extends State<PlanSelectionScreen> {
  final ApiClient _apiClient = ApiClient();
  late final PageController _pageController;
  late String _selectedPlan;
  int _currentPage = 0;
  bool _isSaving = false;
  bool _legacyPlan = false;

  static final _plans = <Map<String, dynamic>>[
    {
      'id': 'free',
      'name': 'Starter',
      'tier': 'FREE TIER',
      'price': 'Free',
      'period': 'No card required',
      'icon': Icons.bolt,
      'features': [
        'Up to 5 polls',
        'Participant target per poll: 1,000',
        'Poll and survey tools',
        'Shareable links and results',
      ],
    },
    {
      'id': 'pro',
      'name': 'Pro',
      'tier': 'PROFESSIONAL',
      'price': '499 KES',
      'period': 'per month',
      'icon': Icons.verified,
      'features': [
        'Up to 50 polls',
        'Participant target per poll: 25,000',
        'Poll and survey tools',
        'Shareable links and results',
      ],
    },
    {
      'id': 'org',
      'name': 'Organization',
      'tier': 'ORGANIZATION',
      'price': '899 KES',
      'period': 'per month',
      'icon': Icons.business,
      'features': [
        'Up to 200 polls',
        'Participant target per poll: 100,000',
        'Poll and survey tools',
        'Shareable links and results',
      ],
    },
  ];

  final TextEditingController _phoneController = TextEditingController();
  bool _phoneLinked = false;
  bool _checkoutEnabled = false;

  @override
  void initState() {
    super.initState();
    _selectedPlan =
        (widget.userData['plan'] as String? ?? 'free').toLowerCase();
    final initialIndex = _plans.indexWhere((p) => p['id'] == _selectedPlan);
    if (initialIndex != -1) {
      _currentPage = initialIndex;
    } else {
      _legacyPlan = _selectedPlan == 'election';
      _selectedPlan = _legacyPlan ? '' : 'free';
      _currentPage = 0;
    }
    _pageController =
        PageController(viewportFraction: 0.86, initialPage: _currentPage);
    _loadExistingPhone();
    _loadPlanCatalog();
  }

  Future<void> _loadPlanCatalog() async {
    final catalog = await _apiClient.fetchPlanCatalog();
    if (!mounted || catalog == null) return;
    _checkoutEnabled = catalog['checkoutEnabled'] == true;
    final plans = catalog['plans'];
    if (plans is! List) return;
    for (final item in plans.whereType<Map<String, dynamic>>()) {
      final key = item['key']?.toString();
      final planIndex = _plans.indexWhere((entry) => entry['id'] == key);
      if (planIndex < 0) continue;
      final plan = _plans[planIndex];
      final amount = item['amount'];
      if (key != 'free' && amount is num) {
        plan['price'] = '${amount.toStringAsFixed(0)} KES';
      }
      final billingDays = item['billingDays'];
      if (billingDays is num)
        plan['period'] = 'per ${billingDays.toInt()} days';
      final polls = item['pollsQuota'];
      final voters = item['voterQuota'];
      if (polls is num) {
        plan['features'] = [
          'Up to ${polls.toInt()} polls',
          (voters is num)
              ? 'Participant target per poll: ${voters.toInt()}'
              : 'Poll and survey tools',
          'Poll and survey tools',
          'Shareable links and results',
        ];
      }
    }
    if (mounted) setState(() {});
  }

  Future<void> _loadExistingPhone() async {
    final prefs = await SharedPreferences.getInstance();
    final existingPhone = prefs.getString('gir_user_phone') ??
        widget.userData['phone']?.toString() ??
        widget.userData['phoneNumber']?.toString() ??
        '';
    if (existingPhone.isNotEmpty && mounted) {
      setState(() {
        _phoneController.text = existingPhone;
        _phoneLinked = true;
      });
    }
  }

  @override
  void dispose() {
    _pageController.dispose();
    _phoneController.dispose();
    super.dispose();
  }

  Future<void> _handleConfirm() async {
    setState(() => _isSaving = true);
    final userId = widget.userData['id']?.toString() ?? '';
    if (userId.isEmpty) {
      setState(() => _isSaving = false);
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Sign in again to continue.')),
      );
      return;
    }
    final currentPlan =
        (widget.userData['plan'] as String? ?? 'free').toLowerCase();
    if (!_legacyPlan && _selectedPlan != currentPlan) {
      if (_selectedPlan == 'free') {
        setState(() => _isSaving = false);
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
              content: Text('Plan downgrades are not available here.')),
        );
        return;
      }
      if (_checkoutEnabled) {
        final checkout = await _apiClient.startPlanCheckout(_selectedPlan);
        final checkoutUrlStr = checkout['checkout_url']?.toString() ?? '';
        if (checkout['success'] == true &&
            checkout['provider'] == 'paystack' &&
            checkoutUrlStr.startsWith('https://checkout.paystack.com')) {
          final opened = await launchUrl(
            Uri.parse(checkoutUrlStr),
            mode: LaunchMode.externalApplication,
          );
          if (mounted) {
            setState(() => _isSaving = false);
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(
                content: Text(opened
                    ? 'Complete payment in Paystack, then return to IcapsQ to refresh your plan.'
                    : 'Open Paystack checkout in your browser to activate your plan.'),
                duration: const Duration(seconds: 6),
              ),
            );
          }
          return;
        }
        final userEmail = widget.userData['email']?.toString().trim() ?? '';
        final pricingUrl = Uri.https(
          'icapsq.mftechnologies.org',
          '/pricing.html',
          {
            'plan': _selectedPlan,
            if (userEmail.isNotEmpty) 'email': userEmail,
          },
        );
        var opened = false;
        try {
          opened = await launchUrl(
            pricingUrl,
            mode: LaunchMode.externalApplication,
          );
        } catch (_) {}
        if (mounted) {
          setState(() => _isSaving = false);
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(opened
                  ? 'Complete secure checkout in your browser. Your plan updates automatically once verified.'
                  : 'Open icapsq.mftechnologies.org/pricing.html to complete secure checkout.'),
              duration: const Duration(seconds: 6),
            ),
          );
        }
        return;
      }

      final userEmail = widget.userData['email']?.toString().trim() ?? '';
      final phoneNote = _phoneController.text.trim();
      final reqRes = await _apiClient.requestPlanUpgrade(
        _selectedPlan,
        email: userEmail,
        note: phoneNote.isNotEmpty ? 'Mobile app · $phoneNote' : 'Mobile app upgrade request',
      );
      if (mounted) {
        setState(() => _isSaving = false);
        final ok = reqRes['success'] == true;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              ok
                  ? (reqRes['message']?.toString() ??
                      'Upgrade request sent! Check your email for activation.')
                  : (reqRes['error']?.toString() ??
                      'Could not send upgrade request. Check your connection.'),
            ),
            duration: const Duration(seconds: 6),
          ),
        );
      }
      return;
    }

    final prefs = await SharedPreferences.getInstance();
    final phone = _phoneController.text.trim();
    final savedPhone =
        (widget.userData['phoneNumber'] ?? widget.userData['phone'] ?? '')
            .toString()
            .trim();
    if (phone.isNotEmpty && phone != savedPhone) {
      final profileResult =
          await _apiClient.updateUserProfile(phoneNumber: phone);
      if (profileResult['success'] != true) {
        if (mounted) {
          setState(() => _isSaving = false);
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(profileResult['error']?.toString() ??
                  'Could not save your phone number. Try again.'),
            ),
          );
        }
        return;
      }
      await prefs.setString('gir_user_phone', phone);
    }
    await prefs.setString(
        'gir_user_plan', _legacyPlan ? currentPlan : _selectedPlan);
    await prefs.setString('gir_user_id', userId);
    await prefs.setString(
        'gir_user_name', widget.userData['fullName']?.toString() ?? 'User');

    if (mounted) {
      setState(() => _isSaving = false);
      widget.onProceed();
    }
  }

  void _scrollToNextPlan() {
    if (_legacyPlan) return;
    if (_currentPage < _plans.length - 1) {
      _pageController.animateToPage(
        _currentPage + 1,
        duration: const Duration(milliseconds: 300),
        curve: Curves.easeInOut,
      );
    } else {
      _pageController.animateToPage(
        0,
        duration: const Duration(milliseconds: 300),
        curve: Curves.easeInOut,
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final userName = widget.userData['fullName'] ?? 'there';

    return Scaffold(
      backgroundColor: const Color(0xFF303030),
      appBar: AppBar(
        backgroundColor: Colors.transparent,
        elevation: 0,
        title: const Text(
          'Choose Plan',
          style: TextStyle(
            color: Colors.white,
            fontWeight: FontWeight.w700,
            fontSize: 18,
          ),
        ),
        centerTitle: true,
      ),
      body: SafeArea(
        child: Column(
          children: [
            // Header
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 8),
              child: Column(
                children: [
                  Text(
                    'Welcome, $userName',
                    style: const TextStyle(
                      color: Colors.white,
                      fontSize: 18,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    _phoneLinked
                        ? 'The same poll and survey tools are in every plan. Swipe to compare limits.'
                        : 'Every plan includes the same tools. Swipe to compare limits or link a phone number.',
                    textAlign: TextAlign.center,
                    style: TextStyle(
                      color: Colors.white.withAlpha(140),
                      fontSize: 13,
                    ),
                  ),
                  const SizedBox(height: 12),
                  // Phone Number Section — show badge if linked, input if not
                  if (_phoneLinked)
                    Container(
                      decoration: BoxDecoration(
                        color: const Color(0xFF3A4A3A),
                        borderRadius: BorderRadius.circular(16),
                        border: Border.all(color: const Color(0xFF5A7A5A)),
                      ),
                      padding: const EdgeInsets.symmetric(
                          horizontal: 14, vertical: 12),
                      child: Row(
                        children: [
                          const Icon(Icons.check_circle,
                              color: Color(0xFF7BC47F), size: 20),
                          const SizedBox(width: 10),
                          Expanded(
                            child: Text(
                              'Phone linked: ${_phoneController.text}',
                              style: const TextStyle(
                                  color: Color(0xFFD0E8D0),
                                  fontSize: 13,
                                  fontWeight: FontWeight.w600),
                            ),
                          ),
                          GestureDetector(
                            onTap: () => setState(() => _phoneLinked = false),
                            child: const Text(
                              'Edit',
                              style: TextStyle(
                                  color: Color(0xFF9AC09E),
                                  fontSize: 12,
                                  decoration: TextDecoration.underline),
                            ),
                          ),
                        ],
                      ),
                    )
                  else
                    Container(
                      decoration: BoxDecoration(
                        color: const Color(0xFF404040),
                        borderRadius: BorderRadius.circular(16),
                        border: Border.all(color: const Color(0xFF606060)),
                      ),
                      padding: const EdgeInsets.symmetric(
                          horizontal: 14, vertical: 2),
                      child: TextField(
                        controller: _phoneController,
                        keyboardType: TextInputType.phone,
                        style:
                            const TextStyle(color: Colors.white, fontSize: 14),
                        decoration: const InputDecoration(
                          icon: Icon(Icons.phone_android,
                              color: Colors.white70, size: 20),
                          hintText: 'Phone Number (optional, +254...)',
                          hintStyle:
                              TextStyle(color: Colors.white38, fontSize: 13),
                          border: InputBorder.none,
                        ),
                      ),
                    ),
                ],
              ),
            ),

            const SizedBox(height: 16),

            // Horizontal Scrolling PageView for Plan Cards
            Expanded(
              child: PageView.builder(
                controller: _pageController,
                itemCount: _plans.length,
                onPageChanged: (index) {
                  if (_legacyPlan) return;
                  setState(() {
                    _currentPage = index;
                    _selectedPlan = _plans[index]['id'] as String;
                  });
                },
                itemBuilder: (context, index) {
                  final plan = _plans[index];
                  final isSelected = plan['id'] == _selectedPlan;

                  return AnimatedContainer(
                    duration: const Duration(milliseconds: 200),
                    margin:
                        const EdgeInsets.symmetric(horizontal: 8, vertical: 12),
                    padding: const EdgeInsets.all(20),
                    decoration: BoxDecoration(
                      color: isSelected
                          ? const Color(0xFF505050)
                          : const Color(0xFF404040),
                      borderRadius: BorderRadius.circular(24),
                      border: Border.all(
                        color:
                            isSelected ? Colors.white : const Color(0xFF606060),
                        width: isSelected ? 2.0 : 1.0,
                      ),
                      boxShadow: isSelected
                          ? [
                              BoxShadow(
                                color: Colors.black.withAlpha(50),
                                blurRadius: 16,
                                offset: const Offset(0, 6),
                              )
                            ]
                          : [],
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        // Card Header Row
                        Row(
                          children: [
                            Container(
                              width: 42,
                              height: 42,
                              decoration: BoxDecoration(
                                color: Colors.white.withAlpha(30),
                                shape: BoxShape.circle,
                              ),
                              child: Icon(plan['icon'] as IconData,
                                  color: Colors.white, size: 22),
                            ),
                            const SizedBox(width: 12),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    plan['name'] as String,
                                    style: const TextStyle(
                                      color: Colors.white,
                                      fontSize: 18,
                                      fontWeight: FontWeight.bold,
                                    ),
                                  ),
                                  Text(
                                    plan['tier'] as String,
                                    style: const TextStyle(
                                      color: Color(0xFFD0D0D0),
                                      fontSize: 11,
                                      fontWeight: FontWeight.w700,
                                      letterSpacing: 1.0,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                            GestureDetector(
                              onTap: _legacyPlan
                                  ? null
                                  : () => _pageController.animateToPage(
                                        index,
                                        duration:
                                            const Duration(milliseconds: 250),
                                        curve: Curves.easeInOut,
                                      ),
                              child: Container(
                                width: 24,
                                height: 24,
                                decoration: BoxDecoration(
                                  shape: BoxShape.circle,
                                  border: Border.all(
                                    color: isSelected
                                        ? Colors.white
                                        : const Color(0xFF888888),
                                    width: 2,
                                  ),
                                  color: isSelected
                                      ? Colors.white
                                      : Colors.transparent,
                                ),
                                child: isSelected
                                    ? const Icon(Icons.check,
                                        size: 16, color: Color(0xFF303030))
                                    : null,
                              ),
                            ),
                          ],
                        ),

                        const SizedBox(height: 18),

                        // Price Row
                        Row(
                          crossAxisAlignment: CrossAxisAlignment.baseline,
                          textBaseline: TextBaseline.alphabetic,
                          children: [
                            Text(
                              plan['price'] as String,
                              style: const TextStyle(
                                color: Colors.white,
                                fontSize: 24,
                                fontWeight: FontWeight.w900,
                              ),
                            ),
                            const SizedBox(width: 8),
                            Text(
                              plan['period'] as String,
                              style: const TextStyle(
                                color: Color(0xFFB0B0B0),
                                fontSize: 13,
                              ),
                            ),
                          ],
                        ),

                        const Divider(
                          color: Color(0xFF606060),
                          height: 28,
                        ),

                        // Features List
                        Expanded(
                          child: ListView(
                            physics: const NeverScrollableScrollPhysics(),
                            children: (plan['features'] as List<String>)
                                .map((feat) => Padding(
                                      padding:
                                          const EdgeInsets.only(bottom: 10),
                                      child: Row(
                                        children: [
                                          const Icon(Icons.check,
                                              size: 16, color: Colors.white),
                                          const SizedBox(width: 10),
                                          Expanded(
                                            child: Text(
                                              feat,
                                              style: const TextStyle(
                                                color: Color(0xFFE0E0E0),
                                                fontSize: 13,
                                              ),
                                            ),
                                          ),
                                        ],
                                      ),
                                    ))
                                .toList(),
                          ),
                        ),
                      ],
                    ),
                  );
                },
              ),
            ),

            const SizedBox(height: 8),

            // Indicator Dots & "View More Plans" Button
            Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: List.generate(_plans.length, (index) {
                final isCurrent = index == _currentPage;
                return AnimatedContainer(
                  duration: const Duration(milliseconds: 200),
                  margin: const EdgeInsets.symmetric(horizontal: 4),
                  width: isCurrent ? 20 : 8,
                  height: 8,
                  decoration: BoxDecoration(
                    color: isCurrent ? Colors.white : const Color(0xFF606060),
                    borderRadius: BorderRadius.circular(4),
                  ),
                );
              }),
            ),

            const SizedBox(height: 10),

            // View More Plans Toggle Button
            TextButton.icon(
              onPressed: _scrollToNextPlan,
              icon: const Icon(Icons.swipe_right,
                  color: Color(0xFFD0D0D0), size: 18),
              label: const Text(
                'View More Plans',
                style: TextStyle(
                  color: Color(0xFFD0D0D0),
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),

            const SizedBox(height: 8),

            // Action Button
            Padding(
              padding: const EdgeInsets.fromLTRB(24, 4, 24, 20),
              child: SizedBox(
                width: double.infinity,
                height: 52,
                child: ElevatedButton(
                  onPressed: _isSaving ? null : _handleConfirm,
                  style: ElevatedButton.styleFrom(
                    backgroundColor: const Color(0xFFE5E5E5),
                    foregroundColor: const Color(0xFF2A2A2A),
                    elevation: 0,
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(26),
                    ),
                  ),
                  child: _isSaving
                      ? const SizedBox(
                          width: 22,
                          height: 22,
                          child: CircularProgressIndicator(
                            color: Color(0xFF2A2A2A),
                            strokeWidth: 2.5,
                          ),
                        )
                      : Text(
                          _legacyPlan ||
                                  _selectedPlan ==
                                      (widget.userData['plan'] as String? ??
                                              'free')
                                          .toLowerCase()
                              ? 'Continue with current plan'
                              : _selectedPlan == 'free'
                                  ? 'Plan downgrade unavailable'
                                  : (_checkoutEnabled
                                      ? 'Continue to secure checkout'
                                      : 'Request ${_selectedPlan == 'org' ? 'Organization' : 'Pro'} Upgrade'),
                          style: const TextStyle(
                            color: Color(0xFF2A2A2A),
                            fontSize: 16,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
